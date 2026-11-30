// export_jobs persistence (one table per tenant schema). Every statement is parameterised and schema-qualified
// with a validated identifier. `db` is anything with .query (a pg Pool or a checked-out client).
import crypto from "crypto";

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const jobTable = (schema) => {
  if (typeof schema !== "string" || !IDENT_RE.test(schema)) throw new Error("invalid tenant schema");
  return `"${schema}".export_jobs`;
};
export const isUuid = (v) => typeof v === "string" && UUID_RE.test(v);

// Stable hash of the request (module + format + canonical filters): the duplicate-submission key.
export const requestHash = (module, format, filters) => {
  const canon = JSON.stringify(Object.keys(filters || {}).sort().map((k) => [k, filters[k]]));
  return crypto.createHash("sha256").update(`${module}|${format}|${canon}`).digest("hex");
};

// Columns that may be shown to a client. file_reference is internal and is never included.
export const PUBLIC_COLUMNS =
  "id, requested_by, requested_by_type, module, format, filters, status, progress, total_records, processed_records, " +
  "file_size, error_message, created_at, started_at, completed_at, expires_at";

export const toPublicJob = (row) => row && ({
  job_id: row.id,
  module: row.module,
  format: row.format,
  status: row.status,
  progress: row.progress,
  processed_records: row.processed_records === null ? null : Number(row.processed_records),
  total_records: row.total_records === null || row.total_records === undefined ? null : Number(row.total_records),
  file_size: row.file_size === null || row.file_size === undefined ? null : Number(row.file_size),
  filters: row.filters,
  requested_by: row.requested_by,
  error_message: row.error_message,
  created_at: row.created_at,
  started_at: row.started_at,
  completed_at: row.completed_at,
  expires_at: row.expires_at,
  download_ready: row.status === "completed" && (!row.expires_at || new Date(row.expires_at) > new Date()),
});

export const jobStore = {
  async insert(db, schema, { requestedBy, requestedByType, module, format, filters, hash }) {
    const { rows } = await db.query(
      `INSERT INTO ${jobTable(schema)} (requested_by, requested_by_type, module, format, filters, filters_hash)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING *`,
      [requestedBy, requestedByType, module, format, JSON.stringify(filters || {}), hash],
    );
    return rows[0];
  },

  async get(db, schema, id) {
    if (!isUuid(id)) return null;
    const { rows } = await db.query(`SELECT * FROM ${jobTable(schema)} WHERE id = $1`, [id]);
    return rows[0] || null;
  },

  // An unfinished identical request of the same user (duplicate submission).
  async findActiveDuplicate(db, schema, requestedBy, hash) {
    const { rows } = await db.query(
      `SELECT * FROM ${jobTable(schema)} WHERE requested_by = $1 AND filters_hash = $2 AND status IN ('queued','processing') LIMIT 1`,
      [requestedBy, hash],
    );
    return rows[0] || null;
  },

  async activeCounts(db, schema, requestedBy) {
    const { rows } = await db.query(
      `SELECT count(*) FILTER (WHERE requested_by = $1)::int AS mine, count(*)::int AS tenant
         FROM ${jobTable(schema)} WHERE status IN ('queued','processing')`,
      [requestedBy],
    );
    return rows[0];
  },

  async countSince(db, schema, requestedBy, sinceIso) {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM ${jobTable(schema)} WHERE requested_by = $1 AND created_at >= $2::timestamptz`,
      [requestedBy, sinceIso],
    );
    return rows[0].n;
  },

  // queued/retrying -> processing. Returns the row, or null when the job is not startable (cancelled, done, ...).
  async markProcessing(db, schema, id) {
    const { rows } = await db.query(
      `UPDATE ${jobTable(schema)}
          SET status = 'processing', started_at = COALESCE(started_at, now()), attempts = attempts + 1,
              progress = 0, processed_records = 0, error_message = NULL
        WHERE id = $1 AND status IN ('queued','processing') RETURNING *`,
      [id],
    );
    return rows[0] || null;
  },

  async setTotal(db, schema, id, total) {
    await db.query(`UPDATE ${jobTable(schema)} SET total_records = $2 WHERE id = $1 AND status = 'processing'`, [id, total]);
  },

  // Returns false when the job is no longer 'processing' (cancelled meanwhile) so the worker can stop.
  async updateProgress(db, schema, id, processed, progress) {
    const r = await db.query(
      `UPDATE ${jobTable(schema)} SET processed_records = $2, progress = LEAST($3, 99) WHERE id = $1 AND status = 'processing'`,
      [id, processed, progress],
    );
    return r.rowCount === 1;
  },

  async markCompleted(db, schema, id, { reference, size, processed, expiresAt }) {
    const r = await db.query(
      `UPDATE ${jobTable(schema)}
          SET status = 'completed', progress = 100, processed_records = $2, total_records = COALESCE(total_records, $2),
              file_reference = $3, file_size = $4, completed_at = now(), expires_at = $5, error_message = NULL
        WHERE id = $1 AND status = 'processing'`,
      [id, processed, reference, size, expiresAt],
    );
    return r.rowCount === 1;
  },

  async markFailed(db, schema, id, message) {
    await db.query(
      `UPDATE ${jobTable(schema)} SET status = 'failed', error_message = $2, completed_at = now() WHERE id = $1 AND status IN ('queued','processing')`,
      [id, message],
    );
  },

  // Retry pending: back to queued with a note (progress restarts on the next attempt).
  async markRetrying(db, schema, id, message) {
    await db.query(
      `UPDATE ${jobTable(schema)} SET status = 'queued', error_message = $2, progress = 0, processed_records = 0 WHERE id = $1 AND status = 'processing'`,
      [id, message],
    );
  },

  async markCancelled(db, schema, id) {
    const r = await db.query(
      `UPDATE ${jobTable(schema)} SET status = 'cancelled', completed_at = now() WHERE id = $1 AND status IN ('queued','processing')`,
      [id],
    );
    return r.rowCount === 1;
  },

  async markExpired(db, schema, id, clearReference = false) {
    await db.query(
      `UPDATE ${jobTable(schema)} SET status = 'expired'${clearReference ? ", file_reference = NULL" : ""} WHERE id = $1 AND status = 'completed'`,
      [id],
    );
  },
};
