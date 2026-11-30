// Completion / failure notifications for exports, through the EXISTING in-app notification table
// (<tenant>.admin_notifications, the one the Admin app's notification list already shows) and, only when
// EXPORT_EMAIL_ENABLED=true and SMTP is configured, the existing nodemailer transport.
//
// Rules:
//  * The in-app notice never contains a link, record data, tenant names or file paths (job id, report name, format).
//  * The e-mail goes only to the person who requested the export, looked up inside the job's own tenant, and only
//    while that account is still active. It is sent once, only by the worker that actually completed (or finally
//    failed) the job, and only AFTER the job row says so.
//  * A completion e-mail carries the download ADDRESS built from the environment's BASE_URL
//    (`<BASE_URL>/api/exports/<job id>/download`); nothing is written if BASE_URL is not set. The address is not a
//    secret and grants nothing: the download endpoint requires a signed-in user of that tenant who owns the job
//    (or an admin of it) and re-checks that on every request. No token or file path is ever put in a message.
//  * A mail server that is down, slow or rejecting never affects the job: sending is time-boxed, failures are
//    logged without the recipient address, and the export stays completed.
import { jobTable } from "./jobStore.js";

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

export const buildNotification = (job, module, outcome) => {
  const fmt = String(job.format).toUpperCase();
  if (outcome === "completed") {
    return {
      title: "Export ready",
      message: `Your ${module.label} export (${fmt}) is ready for download.`,
      type: "export",
      data: { job_id: job.id, module: job.module, format: job.format, status: "completed", requested_by: job.requested_by },
    };
  }
  return {
    title: "Export failed",
    message: `Your ${module.label} export (${fmt}) could not be completed. Please try again.`,
    type: "export",
    data: { job_id: job.id, module: job.module, format: job.format, status: "failed", requested_by: job.requested_by },
  };
};

// Text of the e-mail. `downloadUrl` is null when BASE_URL is not configured.
export const buildEmail = (n, outcome, downloadUrl) => {
  const lines = [n.message, ""];
  if (outcome === "completed") {
    if (downloadUrl) lines.push(`Download address: ${downloadUrl}`, "You must be signed in to FarmYieldIQ with the account that requested the export; the file is private to that account.");
    else lines.push("Open FarmYieldIQ and sign in with the account that requested the export to download it.");
  }
  return { subject: n.title, text: lines.join("\n") };
};

export const downloadUrlFor = (cfg, job) => (cfg.publicBaseUrl ? `${cfg.publicBaseUrl}/api/exports/${job.id}/download` : null);

const withTimeout = (promise, ms) => {
  let t;
  const timeout = new Promise((_, reject) => { t = setTimeout(() => reject(Object.assign(new Error("mail server timed out"), { code: "ETIMEDOUT" })), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
};

// `mailer` is injectable for tests: ({ to, subject, text }) => Promise. By default it uses the existing transport.
export const createNotifier = ({ pool, cfg, log = console, mailer }) => ({
  async notify(schema, job, module, outcome) {
    if (!IDENT_RE.test(schema)) return;
    const n = buildNotification(job, module, outcome);
    try {
      await pool.query(
        `INSERT INTO "${schema}".admin_notifications (title, message, type, data, is_read) VALUES ($1, $2, $3, $4::jsonb, false)`,
        [n.title, n.message, n.type, JSON.stringify(n.data)],
      );
    } catch (e) {
      log.error?.(`[exports] in-app notification failed (job ${job.id}): ${e.code || e.message}`);
    }
    if (!cfg.emailEnabled || (!mailer && !process.env.SMTP_HOST)) return;
    try {
      const to = await this.requesterEmail(schema, job);
      if (!to) return;
      const mail = buildEmail(n, outcome, outcome === "completed" ? downloadUrlFor(cfg, job) : null);
      const send = mailer
        ? mailer({ to, ...mail })
        : import("../utils/notifyEmail.js").then(({ mailTransporter }) => mailTransporter.sendMail({ from: process.env.SMTP_USER, to, ...mail }));
      await withTimeout(send, cfg.emailTimeoutMs || 10000);
    } catch (e) {
      log.error?.(`[exports] e-mail notification failed (job ${job.id}): ${e.code || e.message}`);
    }
  },

  // The requester's address, from inside the job's own tenant, only while the account is active.
  async requesterEmail(schema, job) {
    if (job.requested_by_type === "employee") {
      const { rows } = await pool.query(
        `SELECT COALESCE(contact_email, email) AS e FROM "${schema}".employee_accounts WHERE id = $1 AND is_active IS NOT FALSE`,
        [job.requested_by],
      );
      return rows[0]?.e || null;
    }
    const { rows } = await pool.query(
      "SELECT email AS e FROM public.admin_users WHERE id = $1 AND tenant_schema = $2 AND is_active IS NOT FALSE",
      [job.requested_by, schema],
    );
    return rows[0]?.e || null;
  },
});

export { jobTable };
