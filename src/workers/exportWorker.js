// Export worker — a SEPARATE process from the API server.
//
//   npm run worker:exports            (or: node src/workers/exportWorker.js)
//
// Production: run it under the existing process manager next to the API (see ecosystem.config.cjs for a PM2
// example). It needs the same .env as the API (DATABASE_URL, REDIS_*, JWT_SECRET) plus EXPORTS_ENABLED=true.
// It uses its own small pg pool (EXPORT_DB_POOL_MAX, default 2), so a heavy export cannot starve API requests.
// On SIGTERM/SIGINT it stops taking jobs and waits for the running one (see the shutdown block below); if it is killed
// hard, BullMQ's stalled-job detection hands the job to the next worker, which restarts it from scratch (partial files
// are discarded).
import "dotenv/config";
import { createWorkerRuntime } from "../exports/runtime.js";
import { createExportWorker } from "../exports/queue.js";
import { runExportCleanup } from "../exports/cleanup.js";
import { createGracefulShutdown, installSignalHandlers } from "../utils/gracefulShutdown.js";

const log = {
  info: (m) => console.log(`${new Date().toISOString()} ${m}`),
  warn: (m) => console.warn(`${new Date().toISOString()} ${m}`),
  error: (m) => console.error(`${new Date().toISOString()} ${m}`),
};

const { cfg, pool, storage, service } = await createWorkerRuntime();
if (!cfg.enabled) {
  log.error("EXPORTS_ENABLED is not true - worker not started.");
  process.exit(1);
}
await storage.assertFreeSpace().catch((e) => { log.error(`export storage not usable: ${e.code || e.message}`); process.exit(1); });

const worker = createExportWorker(cfg, service.runExportJob, { log });
log.info(`[exports] worker started (queue "${cfg.queueName}", concurrency ${cfg.workerConcurrency}, batch ${cfg.batchSize}, pid ${process.pid})`);

let timer = null;
if (cfg.autoDelete) {
  const tick = () => runExportCleanup({ pool, cfg, storage, apply: true, log }).catch((e) => log.error(`[exports] cleanup failed: ${e.message}`));
  timer = setInterval(tick, cfg.cleanupIntervalMinutes * 60 * 1000);
  timer.unref();
  log.info(`[exports] automatic cleanup ENABLED every ${cfg.cleanupIntervalMinutes} min`);
} else {
  log.info("[exports] automatic cleanup is OFF (EXPORT_AUTO_DELETE=false): no file or record is ever deleted by the worker");
}

// SIGTERM / SIGINT: stop taking new jobs, let the running job finish (EXPORT_SHUTDOWN_GRACE_MS, default 60 s), then
// close the queue and database connections. Exit 0 = clean; exit 1 = the job did not finish in time (it is not lost:
// BullMQ's stalled-job detection hands it to the next worker, which restarts it from scratch).
const graceMs = Number(process.env.EXPORT_SHUTDOWN_GRACE_MS) > 0 ? Number(process.env.EXPORT_SHUTDOWN_GRACE_MS) : 60000;
installSignalHandlers(createGracefulShutdown({
  name: "exports",
  graceMs,
  log,
  steps: [
    { label: "stop taking new jobs and finish the running one", run: () => worker.close() },
    { label: "stop cleanup timer", run: () => { if (timer) clearInterval(timer); } },
    { label: "close PostgreSQL pool", run: () => pool.end() },
  ],
}));
process.on("unhandledRejection", (e) => log.error(`[exports] unhandled rejection: ${e?.message || e}`));
