// Export module: Admin -> Payments.
//
// Source of truth = the existing Payments API (payment.controller.js, PAYMENT_SPEC):
//   table payments(id, user_id, plot_id, amount, date, description, created_at)
//   filters  user_id (uuid), plot_id (uuid), dateFrom / dateTo on `date` (API names start_date / end_date), search on description
//   default sort  date DESC, id DESC
// No column or filter is invented: the file contains the payment's own fields plus two display values that the
// payment already points to (the partner's name via user_id and the plot number via plot_id) — resolved with ONE
// join per batch, never per row.
//
// Who may export: exactly who may read the list today (GET /api/payments = any signed-in admin or active employee
// of the tenant, see authStaff). Tenant comes only from the verified token.
import { buildKeysetClause } from "../../utils/queryBuilder.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BARE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

const COLUMNS = [
  { key: "id", header: "Payment ID", type: "text", width: 38 },
  { key: "date", header: "Date", type: "datetime", width: 20 },
  { key: "user_id", header: "Partner ID", type: "text", width: 38 },
  { key: "partner_name", header: "Partner", type: "text", width: 28 },
  { key: "plot_number", header: "Plot No", type: "text", width: 14 },
  { key: "description", header: "Description", type: "text", width: 40 },
  { key: "amount", header: "Amount", type: "money", width: 16 },
  { key: "created_at", header: "Created At", type: "datetime", width: 20 },
];

const reject = (errors, msg) => { errors.push(msg); return undefined; };

const parseDate = (v, label, errors) => {
  const s = String(v).trim();
  if (!BARE_DATE_RE.test(s) && !/^\d{4}-\d{2}-\d{2}T/.test(s)) return reject(errors, `${label} must be a date (YYYY-MM-DD) or ISO timestamp`);
  const t = Date.parse(BARE_DATE_RE.test(s) ? `${s}T00:00:00.000Z` : s);
  if (Number.isNaN(t)) return reject(errors, `${label} is not a valid date`);
  return { text: s, ms: t, bare: BARE_DATE_RE.test(s) };
};

// Returns { filters (canonical, safe to store/hash), errors[] }. Unknown keys are rejected, never ignored.
export const validatePaymentFilters = (raw) => {
  const errors = [];
  const filters = {};
  if (raw === undefined || raw === null) return { filters, errors };
  if (typeof raw !== "object" || Array.isArray(raw)) return { filters, errors: ["filters must be an object"] };
  const allowed = new Set(["user_id", "plot_id", "start_date", "end_date", "search"]);
  for (const k of Object.keys(raw)) if (!allowed.has(k)) errors.push(`Unknown filter: ${k}`);
  const clean = (v) => (v === undefined || v === null || v === "" ? undefined : v);
  for (const k of ["user_id", "plot_id"]) {
    const v = clean(raw[k]);
    if (v === undefined) continue;
    if (typeof v !== "string" || !UUID_RE.test(v)) errors.push(`${k} must be a UUID`);
    else filters[k] = v.toLowerCase();
  }
  const s = clean(raw.search);
  if (s !== undefined) {
    if (typeof s !== "string") errors.push("search must be text");
    else if (s.trim()) filters.search = s.trim().slice(0, 100);
  }
  const from = clean(raw.start_date) !== undefined ? parseDate(raw.start_date, "start_date", errors) : undefined;
  const to = clean(raw.end_date) !== undefined ? parseDate(raw.end_date, "end_date", errors) : undefined;
  if (from) filters.start_date = from.text;
  if (to) filters.end_date = to.text;
  if (from && to && from.ms > to.ms) errors.push("start_date must not be after end_date");
  return { filters, errors };
};

const assertSchema = (schema) => {
  if (typeof schema !== "string" || !IDENT_RE.test(schema)) throw new Error("invalid tenant schema");
  return `"${schema}"`;
};

// WHERE clause over payments (no table alias), parameters numbered from `startIdx`.
// Date semantics copied from the Payments API: start = >= ; end = inclusive (a bare date means the whole day).
const buildWhere = (f, startIdx) => {
  const parts = [];
  const params = [];
  let i = startIdx;
  if (f.user_id) { parts.push(`"user_id" = $${i++}::uuid`); params.push(f.user_id); }
  if (f.plot_id) { parts.push(`"plot_id" = $${i++}::uuid`); params.push(f.plot_id); }
  if (f.start_date) {
    parts.push(`"date" >= $${i++}::timestamptz`);
    params.push(BARE_DATE_RE.test(f.start_date) ? `${f.start_date}T00:00:00.000Z` : f.start_date);
  }
  if (f.end_date) {
    if (BARE_DATE_RE.test(f.end_date)) {
      const next = new Date(Date.parse(`${f.end_date}T00:00:00.000Z`) + 86400000).toISOString();
      parts.push(`"date" < $${i++}::timestamptz`);
      params.push(next);
    } else {
      parts.push(`"date" <= $${i++}::timestamptz`);
      params.push(f.end_date);
    }
  }
  if (f.search) {
    parts.push(`"description" ILIKE $${i++}`);
    params.push("%" + f.search.replace(/[\\%_]/g, "\\$&") + "%");
  }
  return { sql: parts.length ? parts.join(" AND ") : "TRUE", params, nextIdx: i };
};

export const paymentsModule = {
  name: "payments",
  label: "Payments",
  columns: COLUMNS,
  validateFilters: validatePaymentFilters,
  // Same people who can read GET /api/payments (authStaff already ran). Kept as a hook for stricter modules.
  canExport: (user) => !!user && !(user.role === "partner" && !user.is_employee),
  // Keyset order of the existing default sort: date DESC, id DESC. `date` is nullable (PostgreSQL puts NULLs first in DESC).
  sort: { col: "date", colType: "timestamp with time zone", idCol: "id", idType: "uuid", asc: false, nullable: true },

  countSql(schema, filters) {
    const S = assertSchema(schema);
    const w = buildWhere(filters, 1);
    return { text: `SELECT count(*)::bigint AS n FROM ${S}.payments WHERE ${w.sql}`, values: w.params };
  },

  // One batch. The page is cut from payments first (index-friendly, LIMIT applies before any join), then the
  // partner name and plot number are looked up for just those rows.
  batchSql(schema, filters, cursor, limit) {
    const S = assertSchema(schema);
    const w = buildWhere(filters, 1);
    let where = w.sql;
    const values = [...w.params];
    if (cursor) {
      const k = buildKeysetClause({ ...this.sort, value: cursor.v, id: cursor.i }, values.length + 1);
      values.push(...k.values);
      where += ` AND ${k.sql}`;
    }
    values.push(limit);
    const text =
      `WITH b AS (SELECT "id", "user_id", "plot_id", "amount", "date", "description", "created_at", "date"::text AS "__cursor_t" ` +
      `FROM ${S}.payments WHERE ${where} ORDER BY "date" DESC, "id" DESC LIMIT $${values.length}) ` +
      `SELECT b."id", b."date", b."user_id", pa."name" AS partner_name, pl."plot_number" AS plot_number, ` +
      `b."description", b."amount", b."created_at", b."__cursor_t" ` +
      `FROM b LEFT JOIN ${S}.partners pa ON pa."id" = b."user_id" LEFT JOIN ${S}.plots pl ON pl."id" = b."plot_id" ` +
      `ORDER BY b."date" DESC, b."id" DESC`;
    return { text, values };
  },

  // Position of the last row of a batch, for the next call (exact text of the timestamp: no precision loss).
  cursorOf: (row) => ({ v: row.__cursor_t ?? null, i: row.id }),
};
