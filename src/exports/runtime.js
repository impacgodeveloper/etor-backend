// Shared wiring for the API process and the worker process: config, storage, a DEDICATED small pg pool for the
// worker, and the service. The API only needs the main pool (job rows) — it never generates files.
import pg from "pg";
import { loadExportConfig } from "./config.js";
import { createExportStorage } from "./storage.js";
import { createExportService } from "./exportService.js";
import { createNotifier } from "./notifications.js";

export const createWorkerRuntime = async (env = process.env) => {
  const cfg = loadExportConfig(env);
  const storage = createExportStorage(cfg);
  // own pool (not the API's): export work can never starve normal requests of connections
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: cfg.dbPoolMax,
    ssl: env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false,
    application_name: "farmyieldiq-export-worker",
    idleTimeoutMillis: 30000,
  });
  pool.on("error", (e) => console.error(`[exports] idle db connection error: ${e.code || e.message}`));
  const { getTenantBlock } = await import("../utils/tenantAccess.js");
  const notifier = createNotifier({ pool, cfg });
  const service = createExportService({ pool, cfg, storage, notifier, isTenantBlocked: async (s) => !!(await getTenantBlock(s)) });
  return { cfg, storage, pool, service };
};
