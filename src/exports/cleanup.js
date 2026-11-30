// Retention sweep. Nothing is ever deleted unless `apply` is true, and the worker only calls it with apply=true
// when EXPORT_AUTO_DELETE=true (default false, needs approval). Dry run reports what WOULD happen.
//
//  * completed jobs past expires_at -> file removed from private storage, status 'expired', reference cleared
//  * .part files older than EXPORT_STALE_TEMP_HOURS (a crashed run) -> removed
//  * files of unfinished (queued/processing) jobs are never touched
import { jobTable } from "./jobStore.js";

export const runExportCleanup = async ({ pool, cfg, storage, apply = false, log = console }) => {
  const report = { apply, tenants: 0, expiredJobs: 0, filesRemoved: 0, staleTempFiles: 0 };
  const { rows: tenants } = await pool.query(
    "SELECT table_schema AS s FROM information_schema.tables WHERE table_name = 'export_jobs' AND table_schema <> 'public' AND table_type = 'BASE TABLE'",
  );
  for (const { s } of tenants) {
    report.tenants++;
    const { rows } = await pool.query(
      `SELECT id, file_reference FROM ${jobTable(s)} WHERE status = 'completed' AND expires_at IS NOT NULL AND expires_at < now()`,
    );
    for (const j of rows) {
      report.expiredJobs++;
      if (!apply) continue;
      if (j.file_reference && (await storage.remove(j.file_reference))) report.filesRemoved++;
      await pool.query(`UPDATE ${jobTable(s)} SET status = 'expired', file_reference = NULL WHERE id = $1 AND status = 'completed'`, [j.id]);
    }
  }
  const stale = await storage.staleTemp(cfg.staleTempHours * 3600 * 1000, apply);
  report.staleTempFiles = stale.length;
  log.info?.(`[exports] cleanup ${apply ? "APPLIED" : "(dry run)"}: ${JSON.stringify(report)}`);
  return report;
};
