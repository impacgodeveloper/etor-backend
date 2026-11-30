// Background export APIs.
//
//   POST /api/exports                 create a job            -> 202 { job_id, status: "queued", format }
//   GET  /api/exports                 history (cursor pagination, standard params)
//   GET  /api/exports/:id             status / progress
//   GET  /api/exports/:id/download    authenticated file download (streamed; no path or public URL is ever exposed)
//   POST /api/exports/:id/cancel      cancel a queued / running job
//
// Identity, role and tenant come ONLY from the verified JWT (req.user / req.tenantSchema via authStaff). Nothing in
// the body or query can choose a tenant or a user. Tenant admins (non-employee staff) see all jobs of their
// tenant; employees only their own. A job that is not visible to the caller answers 404 (no existence leak).
import fs from "fs";
import { pool } from "../config/supabase.js";
import { tenantDb } from "../utils/tenantDb.js";
import { runList } from "../utils/pagination.js";
import { loadExportConfig } from "../exports/config.js";
import { getExportModule, listExportModules } from "../exports/modules/index.js";
import { jobStore, requestHash, toPublicJob, PUBLIC_COLUMNS, isUuid } from "../exports/jobStore.js";
import { createExportStorage } from "../exports/storage.js";
import { queueAvailable, enqueueExport, removeQueuedExport } from "../exports/queue.js";

const fail = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, ...extra });

const identity = (req) => ({
  id: String(req.user.id),
  type: req.user.is_employee ? "employee" : "admin",
  isTenantAdmin: !req.user.is_employee,
});

const canView = (req, job) => identity(req).isTenantAdmin || job.requested_by === String(req.user.id);

const CONTENT_TYPES = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv; charset=utf-8",
};

let storageSingleton = null;
const getStorage = (cfg) => (storageSingleton ??= createExportStorage(cfg));

const stamp = (d) => new Date(d).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "_");

export const createExport = async (req, res, next) => {
  try {
    const cfg = loadExportConfig();
    if (!cfg.enabled) return fail(res, 503, "EXPORTS_DISABLED", "Exports are not enabled on this server.");

    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const mod = getExportModule(body.module);
    if (!mod) return fail(res, 400, "INVALID_MODULE", "Unknown export module.", { modules: listExportModules().map((m) => m.name) });
    const format = body.format === undefined ? "xlsx" : String(body.format).toLowerCase();
    if (!["xlsx", "csv"].includes(format)) return fail(res, 400, "INVALID_FORMAT", "format must be xlsx or csv.");
    const { filters, errors } = mod.validateFilters(body.filters);
    if (errors.length) return fail(res, 400, "INVALID_FILTERS", "The export filters are not valid.", { errors });

    const who = identity(req);
    if (!mod.canExport(req.user)) return fail(res, 403, "FORBIDDEN", "You are not allowed to export this report.");
    const schema = req.tenantSchema;

    // limits (per user and per tenant) — before anything is created
    const hash = requestHash(mod.name, format, filters);
    const dup = await jobStore.findActiveDuplicate(pool, schema, who.id, hash);
    if (dup) return res.status(200).json({ success: true, duplicate: true, message: "An identical export is already in progress", data: { job_id: dup.id, status: dup.status, format: dup.format } });
    const counts = await jobStore.activeCounts(pool, schema, who.id);
    if (counts.mine >= cfg.maxActivePerUser) return fail(res, 429, "EXPORT_LIMIT", "You already have the maximum number of exports running. Wait for one to finish.");
    if (counts.tenant >= cfg.maxActivePerTenant) return fail(res, 429, "EXPORT_LIMIT", "Your organization has the maximum number of exports running. Try again shortly.");
    if ((await jobStore.countSince(pool, schema, who.id, new Date(Date.now() - 3600 * 1000).toISOString())) >= cfg.maxPerUserPerHour) {
      return fail(res, 429, "EXPORT_RATE_LIMIT", "Too many export requests in the last hour.");
    }

    // queue must be reachable BEFORE a job row is created (no orphan rows when Redis is down)
    if (!(await queueAvailable(cfg))) return fail(res, 503, "EXPORT_QUEUE_UNAVAILABLE", "The export service is temporarily unavailable. Please try again later.");

    let job;
    try {
      job = await jobStore.insert(pool, schema, { requestedBy: who.id, requestedByType: who.type, module: mod.name, format, filters, hash });
    } catch (e) {
      if (e.code === "23505") { // two identical clicks at the same moment: the unique index decides
        const again = await jobStore.findActiveDuplicate(pool, schema, who.id, hash);
        if (again) return res.status(200).json({ success: true, duplicate: true, message: "An identical export is already in progress", data: { job_id: again.id, status: again.status, format: again.format } });
      }
      throw e;
    }
    try {
      await enqueueExport(cfg, { jobId: job.id, schema });
    } catch (e) {
      await jobStore.markFailed(pool, schema, job.id, "The export service is temporarily unavailable.").catch(() => {});
      return fail(res, 503, "EXPORT_QUEUE_UNAVAILABLE", "The export service is temporarily unavailable. Please try again later.");
    }
    return res.status(202).json({ success: true, message: "Export request accepted", data: { job_id: job.id, status: "queued", format } });
  } catch (err) {
    next(err);
  }
};

export const getExport = async (req, res, next) => {
  try {
    const job = await jobStore.get(pool, req.tenantSchema, req.params.id);
    if (!job || !canView(req, job)) return fail(res, 404, "NOT_FOUND", "Export not found.");
    res.json({ success: true, data: toPublicJob(job) });
  } catch (err) {
    next(err);
  }
};

export const downloadExport = async (req, res, next) => {
  try {
    const cfg = loadExportConfig();
    const schema = req.tenantSchema;
    const job = await jobStore.get(pool, schema, req.params.id);
    if (!job || !canView(req, job)) return fail(res, 404, "NOT_FOUND", "Export not found.");
    if (job.status === "expired" || (job.status === "completed" && job.expires_at && new Date(job.expires_at) <= new Date())) {
      if (job.status === "completed") await jobStore.markExpired(pool, schema, job.id).catch(() => {}); // status only; no file is deleted here
      return fail(res, 410, "EXPORT_EXPIRED", "This export has expired. Please request it again.");
    }
    if (job.status !== "completed") return fail(res, 409, "EXPORT_NOT_READY", "This export is not ready yet.", { status: job.status });

    const storage = getStorage(cfg);
    // defence in depth: the stored reference must be inside THIS tenant's private folder
    const abs = storage.belongsTo(schema, job.file_reference) ? storage.resolve(job.file_reference) : null;
    if (!abs) return fail(res, 404, "FILE_MISSING", "The export file is not available.");
    let stat;
    try { stat = await fs.promises.stat(abs); } catch { return fail(res, 404, "FILE_MISSING", "The export file is not available."); }

    const filename = `${job.module}_${stamp(job.completed_at || job.created_at)}.${job.format}`;
    res.status(200);
    res.setHeader("Content-Type", CONTENT_TYPES[job.format] || "application/octet-stream");
    res.setHeader("Content-Length", String(stat.size));
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const stream = fs.createReadStream(abs);
    stream.on("error", () => { if (!res.headersSent) fail(res, 404, "FILE_MISSING", "The export file is not available."); else res.destroy(); });
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
};

export const cancelExport = async (req, res, next) => {
  try {
    const cfg = loadExportConfig();
    const schema = req.tenantSchema;
    const job = await jobStore.get(pool, schema, req.params.id);
    if (!job || !canView(req, job)) return fail(res, 404, "NOT_FOUND", "Export not found.");
    if (!["queued", "processing"].includes(job.status)) return fail(res, 409, "NOT_CANCELLABLE", "This export has already finished.", { status: job.status });
    const ok = await jobStore.markCancelled(pool, schema, job.id);
    if (job.status === "queued") await removeQueuedExport(cfg, job.id);
    res.json({ success: ok, message: ok ? "Export cancelled" : "Export could not be cancelled", data: { job_id: job.id, status: ok ? "cancelled" : job.status } });
  } catch (err) {
    next(err);
  }
};

// History: standard cursor pagination (limit, cursor, sort_by, sort_order, start_date, end_date) + module/format/status filters.
export const listExports = (req, res, next) =>
  runList(req, res, next, {
    db: tenantDb, table: "export_jobs", select: PUBLIC_COLUMNS,
    // employees see only their own jobs; tenant admins see the whole tenant (and may filter by requested_by)
    scope: (q, r) => (r.user?.is_employee ? q.eq("requested_by", String(r.user.id)) : q),
    filters: {
      module: {}, format: {}, status: {}, requested_by: { type: "uuid" },
      dateFrom: { col: "created_at", type: "dateFrom" }, dateTo: { col: "created_at", type: "dateTo" },
    },
    sortable: { created_at: "created_at", completed_at: "completed_at", status: "status" },
    defaultSort: { col: "created_at", dir: "desc" },
    transform: (rows) => rows.map(toPublicJob),
  });

export { isUuid };
