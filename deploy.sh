#!/usr/bin/env bash
# FarmYieldIQ backend (etor-backend-main): safe deploy on the Ubuntu server.
# Run it inside the backend folder of a git checkout: the production repository
# impacgodeveloper/etor-backend (backend at the repository root) or the team monorepo
# impacgo-solutions/FarmYieldIQ_code (backend in FarmyeildIq/farmIQ/etor-backend-main).
#
#   ./deploy.sh                 deploy the latest commit of the current branch
#   ./deploy.sh main            switch to / deploy branch "main"
#   ./deploy.sh --check         only run the pre-flight checks, change nothing
#
# FIRST deploy (the server's current code has no deploy.sh yet):
#   git fetch origin
#   git show "origin/main:$(git rev-parse --show-prefix)deploy.sh" > /tmp/deploy.sh
#   bash /tmp/deploy.sh --dir "$PWD" --check
#   bash /tmp/deploy.sh --dir "$PWD" main
#
# Process manager: pm2 (the app whose folder is this one is found automatically) or systemd.
# Override with PM2_APP=<name or id>  or  SYSTEMD_SERVICE=<unit name>.
# If EXPORTS_ENABLED=true, the export worker (pm2 app "farmyieldiq-export-worker", or
# PM2_WORKER=<name>) is restarted too.
#
# What it does, in order (stops at the first problem, before touching anything):
#   1. pre-flight: node >= 18, npm, git, required settings (DATABASE_URL, JWT_SECRET) in .env
#      or in the running app's environment, no local code changes in the backend folder.
#   2. backs up .env, the current commit and node_modules to .deploy-backup/<time>/.
#   3. git fetch + reset to origin/<branch>, restores .env (uploads/ is not tracked: untouched).
#   4. npm ci --omit=dev, syntax check.
#   5. restarts the app, waits for GET /api/health -> 200 with "db":"ok".
#   6. if the health check fails: automatic rollback to the previous commit and node_modules.
# Database migrations are NOT run by this script (see docs/PRODUCTION_DEPLOYMENT.md).
set -euo pipefail

TARGET_BRANCH=""
CHECK_ONLY=0
DIR="$(dirname "$0")"
while (( $# )); do
  case "$1" in
    --check) CHECK_ONLY=1 ;;
    --dir) shift; DIR="${1:?--dir needs a path}" ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) TARGET_BRANCH="$1" ;;
  esac
  shift
done
cd "$DIR"
APP_DIR="$(pwd)"
[[ -f server.js && -f package.json ]] || { echo "✖ $APP_DIR is not the backend folder (no server.js) — use --dir <path>" >&2; exit 1; }
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "✖ $APP_DIR is not inside a git checkout" >&2; exit 1; }
REL="$(git rev-parse --show-prefix)"; REL="${REL%/}"   # backend path inside the repository ("" if repo root)

say()  { printf '\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m✔ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m⚠ %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m✖ %s\033[0m\n' "$*" >&2; exit 1; }

REQUIRED=(DATABASE_URL JWT_SECRET)
SECRET_FILES=(.env)

# ── process manager ──────────────────────────────────────────────────────────
PM=""; PM_ID=""
pm2_id_for_dir() { # pm2 id of the app running from this folder
  pm2 jlist 2>/dev/null | node -e '
    const fs=require("fs");const real=p=>{try{return fs.realpathSync(p)}catch(_){return String(p).replace(/[\\/]+$/,"")}};
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{
      const me=real(process.argv[1]);
      const a=JSON.parse(s).find(p=>p.pm2_env&&p.pm2_env.pm_cwd&&real(p.pm2_env.pm_cwd)===me&&!/exportWorker/.test(p.pm2_env.pm_exec_path||""));
      if(a)process.stdout.write(String(a.pm_id))}catch(_){}})' "$APP_DIR" || true
}
detect_pm() {
  if [[ -n "${SYSTEMD_SERVICE:-}" ]]; then PM=systemd; PM_ID="$SYSTEMD_SERVICE"; return; fi
  if [[ -n "${PM2_APP:-}" ]]; then PM=pm2; PM_ID="$PM2_APP"; return; fi
  if command -v pm2 >/dev/null 2>&1; then
    PM_ID="$(pm2_id_for_dir)"
    [[ -n "$PM_ID" ]] && { PM=pm2; return; }
  fi
  die "Could not find how the app runs. Set PM2_APP=<name|id> or SYSTEMD_SERVICE=<unit> and run again."
}

app_env_dump() {
  case "$PM" in
    pm2) pm2 env "$PM_ID" 2>/dev/null | sed -E 's/^([A-Z0-9_]+): (.*)$/\1=\2/' || true ;;
    systemd) systemctl show "$PM_ID" -p Environment --value 2>/dev/null | tr ' ' '\n' || true ;;
  esac
}
has_setting() {
  local k="$1"
  grep -qE "^\s*${k}\s*=\s*\S" .env 2>/dev/null && return 0
  grep -qE "^${k}=.+" <<<"$RUNNING_ENV" && return 0
  return 1
}
setting() { # print a NON-secret setting (PORT, REDIS_ENABLED, ...); tolerant like dotenv
  local k="$1" v
  v="$(grep -E "^\s*${k}\s*=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true)"
  [[ -z "$v" ]] && v="$(grep -E "^${k}=" <<<"$RUNNING_ENV" | tail -1 | cut -d= -f2- || true)"
  v="$(printf '%s' "$v" | tr -d '\r"'"'" | sed -E 's/[[:space:]]+#.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//')"
  printf '%s' "$v"
}
app_port() { local p; p="$(setting PORT)"; [[ "$p" =~ ^[0-9]+$ ]] || p=5000; printf '%s' "$p"; }

WORKER="${PM2_WORKER:-farmyieldiq-export-worker}"
restart_app() {
  case "$PM" in
    pm2) pm2 restart "$PM_ID" >/dev/null ;;
    systemd) sudo systemctl restart "$PM_ID" ;;
  esac
  if [[ "$(setting EXPORTS_ENABLED)" == "true" && "$PM" == "pm2" ]]; then
    if pm2 describe "$WORKER" >/dev/null 2>&1; then
      pm2 restart "$WORKER" >/dev/null && ok "export worker restarted ($WORKER)"
    else
      pm2 start src/workers/exportWorker.js --name "$WORKER" --kill-timeout 65000 --max-memory-restart 1024M >/dev/null \
        && ok "export worker started ($WORKER)"
    fi
  fi
  [[ "$PM" == "pm2" ]] && { pm2 save >/dev/null 2>&1 || true; }
}

health() { # wait up to 90 s for /api/health -> 200 and "db":"ok"
  local port body="" code=""; port="$(app_port)"
  for _ in $(seq 1 45); do
    body="$(curl -s -m 5 -w '\n%{http_code}' "http://127.0.0.1:${port}/api/health" || true)"
    code="$(tail -1 <<<"$body")"
    if [[ "$code" == "200" ]] && grep -q '"db":"ok"' <<<"$body"; then
      ok "health (port $port): $(head -1 <<<"$body")"; return 0
    fi
    sleep 2
  done
  warn "health check failed on http://127.0.0.1:${port}/api/health — HTTP ${code:-none}: $(head -1 <<<"${body}" | cut -c1-200)"
  [[ "$code" == "503" ]] && warn "503 = the app runs but cannot reach the database (check DATABASE_URL in .env)"
  [[ "$code" == "000" || -z "$code" ]] && warn "no answer on port $port — is PORT in .env the port this app listens on? (pm2 logs $PM_ID)"
  return 1
}

install_packages() {
  say "installing packages (npm ci --omit=dev)"
  npm ci --omit=dev --no-audit --no-fund >/dev/null || { warn "npm ci failed — trying npm install"; npm install --omit=dev --no-audit --no-fund >/dev/null; }
  ok "packages installed"
}

# ── 1. pre-flight ────────────────────────────────────────────────────────────
say "pre-flight checks in $APP_DIR (repository: $REPO_ROOT)"
command -v git  >/dev/null || die "git is not installed"
command -v node >/dev/null || die "node is not installed"
command -v npm  >/dev/null || die "npm is not installed"
command -v curl >/dev/null || die "curl is not installed"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
(( NODE_MAJOR >= 18 )) || die "node $(node -v) is too old — need 18 or newer (20 LTS recommended)"
ok "node $(node -v), npm $(npm -v)"
detect_pm
ok "app runs under $PM ($PM_ID)"
RUNNING_ENV="$(app_env_dump)"

missing=()
for k in "${REQUIRED[@]}"; do has_setting "$k" || missing+=("$k"); done
(( ${#missing[@]} )) && die "missing settings: ${missing[*]} (see .env.example)"
ok "required settings present (DATABASE_URL, JWT_SECRET)"
if [[ "$(setting REDIS_ENABLED)" == "true" ]]; then has_setting REDIS_HOST || die "REDIS_ENABLED=true but REDIS_HOST is missing"; fi
if [[ "$(setting EXPORTS_ENABLED)" == "true" && "$(setting REDIS_ENABLED)" != "true" ]]; then
  warn "EXPORTS_ENABLED=true needs Redis (the export queue) — set REDIS_ENABLED=true and REDIS_* too"
fi
ok "PORT=$(app_port) REDIS_ENABLED=$(setting REDIS_ENABLED || true) EXPORTS_ENABLED=$(setting EXPORTS_ENABLED || true)"

if [[ -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no | grep -v ' node_modules/' || true)" ]]; then
  git -C "$REPO_ROOT" status --short --untracked-files=no | grep -v ' node_modules/' | head -20
  die "this checkout has local code changes (above) — commit or stash them first"
fi
ok "no local code changes"

if (( CHECK_ONLY )); then ok "pre-flight passed (--check: nothing changed)"; exit 0; fi

# ── 2. backup ────────────────────────────────────────────────────────────────
PREV_COMMIT="$(git rev-parse HEAD)"
BACKUP=".deploy-backup/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP"
for f in "${SECRET_FILES[@]}"; do [[ -f "$f" ]] && cp -p "$f" "$BACKUP/"; done
echo "$PREV_COMMIT" > "$BACKUP/previous-commit"
[[ -d node_modules ]] && mv node_modules "$BACKUP/node_modules"   # instant; restored as-is on rollback
chmod 700 .deploy-backup "$BACKUP"
ok "backup: $BACKUP (previous commit ${PREV_COMMIT:0:7}, .env, node_modules)"

restore_secrets() { for f in "${SECRET_FILES[@]}"; do [[ -f "$BACKUP/$f" ]] && cp -p "$BACKUP/$f" "$f"; done; chmod 600 .env 2>/dev/null || true; }
on_exit() {
  local code=$?
  restore_secrets
  if [[ ! -d node_modules && -d "$BACKUP/node_modules" ]]; then mv "$BACKUP/node_modules" node_modules; fi
  if (( code != 0 )); then
    warn "deploy did not finish (exit $code). .env restored. Backup: $BACKUP (previous commit ${PREV_COMMIT:0:7})"
  fi
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

rollback() {
  warn "ROLLING BACK to ${PREV_COMMIT:0:7}"
  git -C "$REPO_ROOT" checkout -q -f "$PREV_COMMIT"
  restore_secrets
  if [[ -d "$BACKUP/node_modules" ]]; then
    rm -rf node_modules && mv "$BACKUP/node_modules" node_modules && ok "previous node_modules restored"
  else
    install_packages || true
  fi
  restart_app
  if health; then warn "rolled back — the previous version is running again (detached at ${PREV_COMMIT:0:7}; 'git checkout <branch>' later)"; else die "rollback did not come up healthy — check: pm2 logs"; fi
  exit 1
}

# ── 3. update code ───────────────────────────────────────────────────────────
say "updating code"
git -C "$REPO_ROOT" fetch --prune origin
BRANCH="${TARGET_BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"
[[ "$BRANCH" == "HEAD" ]] && die "detached HEAD — pass a branch: ./deploy.sh main"
git -C "$REPO_ROOT" checkout -q -f "$BRANCH"
git -C "$REPO_ROOT" reset -q --hard "origin/$BRANCH"
restore_secrets
NEW_COMMIT="$(git rev-parse HEAD)"
ok "code: ${PREV_COMMIT:0:7} → ${NEW_COMMIT:0:7} ($BRANCH)"

# ── 4. packages + syntax ─────────────────────────────────────────────────────
install_packages || rollback
node --check server.js || rollback
ok "server.js syntax ok"

# ── 5. restart + health ──────────────────────────────────────────────────────
say "restarting ($PM $PM_ID)"
restart_app
health || rollback

ls -1d .deploy-backup/*/ 2>/dev/null | sort | head -n -3 | xargs -r rm -rf   # keep the 3 newest backups
ok "deployed ${NEW_COMMIT:0:7}. Backup of the previous state: $BACKUP"
echo "   Next: watch 'pm2 logs' for a while. Redis, exports and index migrations: docs/PRODUCTION_DEPLOYMENT.md"
