// The export engine: runs ONE export job end to end. Used by the BullMQ worker (and directly by tests/benchmarks).
//
//  1. load the job row from the tenant's export_jobs and re-authorise everything (the queue message is not trusted)
//  2. mark it processing, count the rows, then read the data in keyset batches (no OFFSET, no big transaction)
//  3. stream each batch into a .part file (xlsx via ExcelJS streaming writer, csv via a file stream)
//  4. rename the file to its private name, mark completed (progress 100 only now), notify the requester
//  Any failure removes the partial file; retryable failures go back to 'queued' for BullMQ's next attempt.
import { ExportError, toSafeError } from "./errors.js";
import { getExportModule } from "./modules/index.js";
import { jobStore } from "./jobStore.js";
import { CsvWriter } from "./writers/csvWriter.js";
import { XlsxWriter } from "./writers/xlsxWriter.js";

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

// Who is asking, right now? Checked live at processing time (the account may have been disabled or removed since
// the request was accepted). Returns { ok, reason }.
export const defaultAuthorize = async ({ pool, schema, job, isTenantBlocked }) => {
  if (!IDENT_RE.test(schema)) return { ok: false, reason: "bad tenant" };
  const { rows: t } = await pool.query("SELECT 1 FROM public.admin_users WHERE tenant_schema = $1 LIMIT 1", [schema]);
  if (!t.length) return { ok: false, reason: "tenant not found" };
  if (isTenantBlocked && (await isTenantBlocked(schema))) return { ok: false, reason: "tenant suspended" };
  if (job.requested_by_type === "employee") {
    const { rows } = await pool.query(`SELECT is_active FROM "${schema}".employee_accounts WHERE id = $1`, [job.requested_by]);
    if (!rows.length || rows[0].is_active === false) return { ok: false, reason: "employee inactive" };
  } else if (job.requested_by_type === "admin") {
    const { rows } = await pool.query("SELECT role FROM public.admin_users WHERE id = $1 AND tenant_schema = $2", [job.requested_by, schema]);
    if (!rows.length || rows[0].role === "platform_super_admin") return { ok: false, reason: "admin not in this tenant" };
  } else return { ok: false, reason: "unknown requester type" };
  return { ok: true };
};

export const createExportService = ({ pool, cfg, storage, notifier, authorize = defaultAuthorize, isTenantBlocked, log = console, now = () => Date.now() }) => {
  // Keyset batches. `client` is one dedicated connection with the tenant schema set on it.
  async function* readBatches(client, mod, schema, filters, batchSize) {
    let cursor = null;
    for (;;) {
      const q = mod.batchSql(schema, filters, cursor, batchSize);
      const { rows } = await client.query(q.text, q.values);
      if (!rows.length) return;
      yield rows;
      if (rows.length < batchSize) return;
      cursor = mod.cursorOf(rows[rows.length - 1]);
    }
  }

  async function runExportJob({ jobId, schema, attempt = 0, maxAttempts = 1 }) {
    if (!IDENT_RE.test(String(schema))) throw new ExportError("BAD_JOB", "Invalid export job.", { retryable: false });
    const startedAt = now();
    const deadline = startedAt + cfg.jobTimeoutMs;
    let partFile = null;
    let writer = null;
    let client = null;
    let onClientError = null;
    let job = await jobStore.get(pool, schema, jobId);
    if (!job) throw new ExportError("JOB_NOT_FOUND", "Export job not found.", { retryable: false });
    if (["completed", "failed", "cancelled", "expired"].includes(job.status)) return { skipped: true, status: job.status }; // restart-safe

    const mod = getExportModule(job.module);
    try {
      // ---- re-authorise: never trust the queue message / job row alone ------------------------------------
      if (!mod) throw new ExportError("UNKNOWN_MODULE", "This report is not available.", { retryable: false });
      if (!["xlsx", "csv"].includes(job.format)) throw new ExportError("BAD_FORMAT", "Unsupported export format.", { retryable: false });
      const auth = await authorize({ pool, schema, job, isTenantBlocked });
      if (!auth.ok) throw new ExportError("NOT_AUTHORIZED", "You are no longer allowed to run this export.", { retryable: false });
      const check = mod.validateFilters(job.filters);
      if (check.errors.length) throw new ExportError("BAD_FILTERS", "The export filters are not valid.", { retryable: false });
      const filters = check.filters;

      const started = await jobStore.markProcessing(pool, schema, jobId);
      if (!started) return { skipped: true, status: "not-startable" }; // cancelled in the meantime

      await storage.assertFreeSpace();
      partFile = await storage.partPath(schema, jobId);
      await storage.removeFile(partFile); // a restarted/retried run starts from scratch

      client = await pool.connect();
      // A connection that the server kills while it is checked out emits 'error' on the client; without a listener
      // that would crash the whole worker. The running query rejects as well, which is what fails (and retries) the job.
      onClientError = (e) => log.error?.(`[exports] job ${jobId}: database connection error: ${e?.code || e?.message}`);
      client.on("error", onClientError);
      await client.query(`SET search_path TO "${schema}", public`);
      await client.query(`SET statement_timeout = ${Math.trunc(cfg.statementTimeoutMs)}`);

      const cq = mod.countSql(schema, filters);
      const total = Number((await client.query(cq.text, cq.values)).rows[0].n);
      await jobStore.setTotal(pool, schema, jobId, total);

      writer = job.format === "csv"
        ? new CsvWriter(partFile, mod.columns)
        : new XlsxWriter(partFile, mod.columns, { title: mod.label, maxRows: cfg.xlsxMaxRows });

      let processed = 0;
      let lastReport = 0;
      for await (const rows of readBatches(client, mod, schema, filters, cfg.batchSize)) {
        if (now() > deadline) throw new ExportError("TIMEOUT", "The export took too long and was stopped.", { retryable: false });
        await writer.writeRows(rows);
        processed += rows.length;
        if (now() - lastReport >= cfg.progressIntervalMs) {
          lastReport = now();
          const pct = total > 0 ? Math.floor((processed / total) * 100) : 0;
          const stillRunning = await jobStore.updateProgress(pool, schema, jobId, processed, pct);
          if (!stillRunning) throw new ExportError("CANCELLED", "Export cancelled.", { retryable: false, status: 499 });
        }
      }
      await writer.close();
      writer = null;

      const { reference, size } = await storage.finalize(schema, partFile, job.format);
      partFile = null;
      const expiresAt = new Date(now() + cfg.retentionHours * 3600 * 1000).toISOString();
      const done = await jobStore.markCompleted(pool, schema, jobId, { reference, size, processed, expiresAt });
      if (!done) { await storage.remove(reference); return { skipped: true, status: "cancelled-at-finish" }; }
      const fresh = await jobStore.get(pool, schema, jobId);
      if (notifier) await notifier.notify(schema, fresh, mod, "completed");
      return { status: "completed", processed, total, size, ms: now() - startedAt, reference };
    } catch (err) {
      try { writer?.destroy(); } catch { /* ignore */ }
      if (partFile) await storage.removeFile(partFile).catch(() => {});
      if (err instanceof ExportError && err.code === "CANCELLED") return { status: "cancelled" };
      const safe = toSafeError(err);
      log.error?.(`[exports] job ${jobId} attempt ${attempt + 1}/${maxAttempts} failed: ${safe.code} ${err?.code || ""} ${err?.message || ""}`.trim());
      const finalAttempt = !safe.retryable || attempt + 1 >= maxAttempts;
      if (finalAttempt) {
        await jobStore.markFailed(pool, schema, jobId, safe.message).catch(() => {});
        const failed = await jobStore.get(pool, schema, jobId).catch(() => null);
        if (notifier && failed && mod) await notifier.notify(schema, failed, mod, "failed");
      } else {
        await jobStore.markRetrying(pool, schema, jobId, safe.message).catch(() => {});
      }
      const out = new ExportError(safe.code, safe.message, { retryable: !finalAttempt, cause: err });
      out.final = finalAttempt;
      throw out;
    } finally {
      if (client) {
        // keep a listener attached until the connection is released or discarded
        try { client.__fyiqSchema = undefined; await client.query("RESET search_path"); await client.query("RESET statement_timeout"); client.release(); }
        catch { client.release(true); } // a broken connection is discarded, never returned to the pool
        if (onClientError) client.removeListener("error", onClientError);
      }
    }
  }

  return { runExportJob, readBatches };
};
