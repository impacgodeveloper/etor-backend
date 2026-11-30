// BullMQ plumbing on the EXISTING Redis (same REDIS_* settings as the cache layer).
//
//  * producer side (API process): fails FAST when Redis is down (no offline command queue, short timeouts) so an
//    export request answers 503 immediately instead of hanging
//  * consumer side (worker process): normal blocking connection, concurrency/lock/stall settings from config
// Job payload is only { jobId, schema }: everything else is read from the tenant's export_jobs row and re-authorised.
import { Queue, Worker, UnrecoverableError } from "bullmq";

const producerConnection = (cfg) => ({
  ...cfg.redis,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  connectTimeout: 2000,
  retryStrategy: (times) => Math.min(times * 250, 3000),
});

const workerConnection = (cfg) => ({
  ...cfg.redis,
  maxRetriesPerRequest: null, // required by BullMQ for blocking commands
  connectTimeout: 5000,
});

export const defaultJobOptions = (cfg) => ({
  attempts: cfg.maxAttempts,
  backoff: { type: "exponential", delay: cfg.retryBackoffMs },
  removeOnComplete: { age: 7 * 24 * 3600, count: 5000 },
  removeOnFail: { age: 14 * 24 * 3600, count: 5000 },
});

let queueSingleton = null;
export const getExportQueue = (cfg) => {
  if (!queueSingleton) {
    queueSingleton = new Queue(cfg.queueName, { connection: producerConnection(cfg), defaultJobOptions: defaultJobOptions(cfg) });
    queueSingleton.on("error", () => { /* connection errors surface as 503 on use; never crash the API */ });
  }
  return queueSingleton;
};

// Is Redis reachable right now? (a cheap queue command with a hard timeout; any error or timeout = not available)
export const queueAvailable = async (cfg) => {
  const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms));
  try {
    const q = getExportQueue(cfg);
    await Promise.race([q.waitUntilReady().then(() => q.getJobCounts("waiting")), timeout(1500)]);
    return true;
  } catch {
    return false;
  }
};

export const enqueueExport = (cfg, { jobId, schema }) =>
  getExportQueue(cfg).add("export", { jobId, schema }, { jobId });

export const removeQueuedExport = async (cfg, jobId) => {
  try { const j = await getExportQueue(cfg).getJob(jobId); if (j) await j.remove(); } catch { /* best effort */ }
};

export const queueStats = async (cfg) => {
  const q = getExportQueue(cfg);
  return q.getJobCounts("waiting", "active", "delayed", "failed", "completed");
};

export const closeExportQueue = async () => { if (queueSingleton) { await queueSingleton.close(); queueSingleton = null; } };

// Worker. `run` is service.runExportJob. A final (non-retryable) failure is raised as UnrecoverableError so BullMQ
// does not retry it; a retryable one is rethrown normally and BullMQ applies the backoff.
export const createExportWorker = (cfg, run, { log = console } = {}) => {
  const worker = new Worker(
    cfg.queueName,
    async (job) => {
      try {
        return await run({ jobId: job.data.jobId, schema: job.data.schema, attempt: job.attemptsMade, maxAttempts: job.opts.attempts ?? cfg.maxAttempts });
      } catch (err) {
        if (err?.final) throw new UnrecoverableError(err.message);
        throw err;
      }
    },
    {
      connection: workerConnection(cfg),
      concurrency: cfg.workerConcurrency,
      lockDuration: cfg.lockDurationMs,
      stalledInterval: cfg.stalledIntervalMs, // a job whose worker died is picked up again after the lock lapses
      maxStalledCount: 3,
    },
  );
  worker.on("error", (e) => log.error?.(`[exports] worker error: ${e.message}`));
  worker.on("failed", (job, e) => log.warn?.(`[exports] job ${job?.id} failed: ${e.message}`));
  return worker;
};
