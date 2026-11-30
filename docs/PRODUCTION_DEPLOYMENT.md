# FarmYieldIQ: production deployment

Production API: `https://etor.impacgo.com/api`. Backend repository: **`impacgodeveloper/etor-backend`** (`main`),
the same code as `FarmyeildIq/farmIQ/etor-backend-main` in the team monorepo `impacgo-solutions/FarmYieldIQ_code`.
Web apps (GitHub Pages, compiled builds): `impacgo-solutions/FarmYieldIQ`, `farmyieldiq-partner`, `farmyieldiq-admin`.

## What this release changes for production

The new code is **safe to deploy with the current production `.env` unchanged**:

| Feature | Default | Effect when not configured |
|---|---|---|
| Redis cache | `REDIS_ENABLED` unset/false | API works exactly as before, no cache |
| Background exports | `EXPORTS_ENABLED=false` | `POST /api/exports` answers 503 `EXPORTS_DISABLED` |
| Cursor pagination | on | old (offset) requests keep working |
| New indexes | not created | everything works, list queries are just not faster yet |
| `CURSOR_SECRET`, `EXPORT_FILE_SECRET` | derived from `JWT_SECRET` | nothing to set |

New npm packages (`ioredis`, `bullmq`, …) are installed by `deploy.sh` (`npm ci`).

## 1. Deploy the code (server, SSH)

The server folder must be a git checkout of `impacgodeveloper/etor-backend` (or of the monorepo). Inside the backend folder:

```bash
cd <backend folder on the server>     # etor-backend checkout (monorepo: <checkout>/FarmyeildIq/farmIQ/etor-backend-main)
git fetch origin
git show "origin/main:$(git rev-parse --show-prefix)deploy.sh" > /tmp/deploy.sh   # first time only
bash /tmp/deploy.sh --dir "$PWD" --check     # pre-flight, changes nothing
bash /tmp/deploy.sh --dir "$PWD" main        # deploy
# later deploys:  ./deploy.sh --check  &&  ./deploy.sh main
```

`deploy.sh` backs up `.env` + `node_modules`, updates the code, runs `npm ci`, restarts pm2, waits for
`GET /api/health` → `"db":"ok"` and **rolls back automatically** if that fails.
`uploads/` is not tracked by git and is never touched.

Check afterwards: `curl -s https://etor.impacgo.com/api/health` → `{"success":true,"db":"ok",...,"cache":{...}}`
(the `cache` field only exists in the new code).

## 2. Turn on Redis (optional, recommended)

The server already runs `redis-server` (used by Calviq on DB 5 and 6). Give FarmYieldIQ its own DB number:

```
REDIS_ENABLED=true
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_PASSWORD=            # empty if the server's Redis has no password
REDIS_DB=7
REDIS_KEY_PREFIX=fyiq
```

Then `pm2 restart <app> --update-env` and check `/api/health` → `"cache":{"enabled":true,"status":"ok"}`.
If Redis ever goes down the API keeps answering from the database. Details: `docs/REDIS_CACHE.md`.

## 3. Database indexes (optional, recommended; do the TEST database first)

Lock-free (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`), idempotent, per tenant schema + `public`.
The runner refuses a database whose name contains `prod` unless `--allow-production` is given.

```bash
node scripts/cursor-indexes.mjs                           # dry run: shows what it would do
node scripts/cursor-indexes.mjs --tier=all --apply        # tiers 1-3 (pagination + lookups; tier 4 is never included) — add --allow-production on prod
psql "$DATABASE_URL" -f database/migrations/20261128_drop_duplicate_notifications_index_up.sql   # optional clean-up
```

Rollback: `node scripts/cursor-indexes.mjs --tier=all --direction=down --apply` (drops only these indexes).

## 4. Background exports (optional)

Needs Redis (step 2). Then:

```bash
node scripts/export-jobs-migration.mjs                    # dry run
node scripts/export-jobs-migration.mjs --apply            # + --allow-production on prod
# .env: EXPORTS_ENABLED=true   (EXPORT_DIR outside uploads/, e.g. /var/lib/farmyieldiq/exports)
pm2 start src/workers/exportWorker.js --name farmyieldiq-export-worker --kill-timeout 65000 --max-memory-restart 1024M
pm2 restart <app> --update-env && pm2 save
```

`deploy.sh` restarts the worker automatically on later deploys when `EXPORTS_ENABLED=true`.

## 5. Web / mobile apps

All three apps default to `localhost`. **Every production build must pass the API address:**

```bash
# farmIQ (admin/staff) and partner app: WITH /api
flutter build web --release --dart-define=API_BASE_URL=https://etor.impacgo.com/api
# super-admin app: WITHOUT /api (it appends /api/... itself)
flutter build web --release --dart-define=API_BASE_URL=https://etor.impacgo.com
```

Back up the served web folder on the server before copying `build/web/*` into it.

## Rollback

`deploy.sh` rolls back by itself when the health check fails. By hand: the previous commit is in
`.deploy-backup/<time>/previous-commit`; `git checkout -f <commit>`, put back `node_modules` from the same
backup folder, `pm2 restart <app>`.
