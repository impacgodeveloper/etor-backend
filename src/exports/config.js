// Background export configuration. Everything comes from environment variables (no hardcoded hosts or secrets)
// and is read lazily, so dotenv / tests can set the environment first.
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const bool = (v, d) => (v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, d, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : d;
};

export const loadExportConfig = (env = process.env) => ({
  // Master switch. When false the /api/exports routes answer 503 EXPORTS_DISABLED and nothing touches Redis.
  enabled: bool(env.EXPORTS_ENABLED, false),
  queueName: env.EXPORT_QUEUE_NAME || "exports",
  // Rows per database round trip. Memory use is bounded by this, not by the size of the export.
  batchSize: int(env.EXPORT_BATCH_SIZE, 5000, { min: 50, max: 50000 }),
  // Private folder for generated files. Must NOT be inside uploads/ (which is served by express.static).
  dir: path.resolve(env.EXPORT_DIR || path.join(ROOT, "exports")),
  // Completed files can be downloaded for this long.
  retentionHours: int(env.EXPORT_RETENTION_HOURS, 48, { min: 1 }),
  // OFF by default: nothing is ever deleted unless this is switched on (needs approval).
  autoDelete: bool(env.EXPORT_AUTO_DELETE, false),
  cleanupIntervalMinutes: int(env.EXPORT_CLEANUP_INTERVAL_MINUTES, 60, { min: 1 }),
  // Half-written files (.part) older than this are removed by the cleanup.
  staleTempHours: int(env.EXPORT_STALE_TEMP_HOURS, 6, { min: 1 }),
  workerConcurrency: int(env.EXPORT_WORKER_CONCURRENCY, 1, { min: 1, max: 8 }),
  // A running job renews its lock; if the worker dies the lock lapses and another worker takes the job over.
  lockDurationMs: int(env.EXPORT_LOCK_DURATION_MS, 60000, { min: 2000 }),
  stalledIntervalMs: int(env.EXPORT_STALLED_INTERVAL_MS, 15000, { min: 1000 }),
  jobTimeoutMs: int(env.EXPORT_JOB_TIMEOUT_MS, 30 * 60 * 1000, { min: 1000 }),
  maxAttempts: int(env.EXPORT_MAX_ATTEMPTS, 2, { min: 1, max: 5 }),
  retryBackoffMs: int(env.EXPORT_RETRY_BACKOFF_MS, 30000, { min: 0 }),
  // Per-user / per-tenant limits (HTTP 429 beyond them).
  maxActivePerUser: int(env.EXPORT_MAX_ACTIVE_PER_USER, 2, { min: 1 }),
  maxActivePerTenant: int(env.EXPORT_MAX_ACTIVE_PER_TENANT, 5, { min: 1 }),
  maxPerUserPerHour: int(env.EXPORT_MAX_PER_USER_PER_HOUR, 20, { min: 1 }),
  // Excel worksheet limit is 1,048,576 rows including the header; more rows continue on a new worksheet.
  xlsxMaxRows: int(env.EXPORT_XLSX_MAX_ROWS, 1048576, { min: 2, max: 1048576 }),
  // The worker has its own small pool: it can never exhaust the API's connections.
  dbPoolMax: int(env.EXPORT_DB_POOL_MAX, 2, { min: 1, max: 10 }),
  statementTimeoutMs: int(env.EXPORT_STATEMENT_TIMEOUT_MS, 120000, { min: 1000 }),
  minFreeBytes: int(env.EXPORT_MIN_FREE_BYTES, 200 * 1024 * 1024, { min: 0 }),
  progressIntervalMs: int(env.EXPORT_PROGRESS_INTERVAL_MS, 1000, { min: 0 }),
  emailEnabled: bool(env.EXPORT_EMAIL_ENABLED, false),
  // Public base URL of this environment (the same BASE_URL the app already uses for file URLs). Used only to write the
  // download address in the completion e-mail; empty = no link is written (never a guessed or localhost address).
  publicBaseUrl: String(env.BASE_URL || "").trim().replace(/\/+$/, ""),
  // An unreachable mail server must never hold a worker: sending is abandoned after this many milliseconds.
  emailTimeoutMs: int(env.EXPORT_EMAIL_TIMEOUT_MS, 10000, { min: 1000, max: 120000 }),
  // Used to derive the (non-reversible) per-tenant folder name.
  fileSecret: env.EXPORT_FILE_SECRET || env.JWT_SECRET || "",
  redis: {
    host: env.REDIS_HOST || "127.0.0.1",
    port: int(env.REDIS_PORT, 6379, { min: 1 }),
    password: env.REDIS_PASSWORD || undefined,
    db: int(env.REDIS_DB, 0),
  },
});
