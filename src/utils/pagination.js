// Reusable pagination / filtering / search / sorting for REST list endpoints.
//
// Two modes, both on every endpoint that uses runList():
//
//  1. CURSOR (keyset) - for infinite scroll and large tables. No OFFSET, cost independent of depth.
//       GET /api/plots?cursor=start&limit=50&sortBy=total_price&sortOrder=desc&status=Sold
//       GET /api/plots?cursor=<next_cursor from the previous response>&limit=50&...same filters
//     { success, count, data: [...],
//       pagination: { limit, has_more, next_cursor }            (camelCase hasNextPage / nextCursor too) }
//
//  2. OFFSET - page numbers for small / medium screens (and backward compatibility).
//       GET /api/plots?page=3&limit=50
//     { ..., pagination: { page, limit, totalRecords, totalPages, hasNextPage, hasPreviousPage,
//                          nextPage, previousPage, has_more } }
//     Deep offsets are refused (PAGINATION_MAX_OFFSET, default 10,000 rows) with a pointer to cursor mode.
//
//  3. LEGACY - no page/limit/cursor: same body as before, capped at PAGINATION_LEGACY_MAX rows
//     (default 10,000) and flagged with X-Result-Truncated when the cap is hit.
//
// Cursor design
//  - Ordered by (sort column, id). `id` is a unique tie-breaker, so rows can neither repeat nor be
//    skipped, even with thousands of identical timestamps or rows inserted while the user scrolls.
//  - The cursor stores the exact database text of the last row's sort value (no JavaScript rounding)
//    and its id. The next page asks for rows strictly after that pair: ("col","id") < ($1,$2).
//  - Any whitelisted sortBy works, ASC or DESC. Nullable columns follow PostgreSQL's default null
//    ordering, so cursor mode orders exactly like offset mode.
//  - Cursors are HMAC-signed (key derived from CURSOR_SECRET or JWT_SECRET), expire (default 24 h) and
//    are bound to tenant, user, endpoint, sort and filter/search values. A cursor from another tenant,
//    user, sort or filter set is rejected (400), so it can never widen access or mix result sets.
//    A cursor is only a position, never an authorization: every request still passes auth middleware
//    and the tenant / per-user scope below.
//
// Security: tenant isolation is NOT taken from the query string. `spec.db(req)` returns the
// schema-scoped client from the verified JWT, and `spec.scope(q, req)` adds mandatory per-user
// restrictions (e.g. a partner's own rows). Sort and search columns come from whitelists; every value
// is a bound parameter.
import crypto from "crypto";
import { pool } from "../config/supabase.js";
import { buildKeysetClause } from "./queryBuilder.js";

const num = (v, d, min = 1) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= min ? n : d;
};

export const paginationConfig = (env = process.env) => ({
  defaultLimit: num(env.PAGINATION_DEFAULT_LIMIT, 50),
  maxLimit: num(env.PAGINATION_MAX_LIMIT, 100),
  legacyMax: num(env.PAGINATION_LEGACY_MAX, 10000),
  maxOffset: num(env.PAGINATION_MAX_OFFSET, 10000, 0), // 0 = unlimited
  cursorTtlSeconds: num(env.CURSOR_TTL_SECONDS, 24 * 3600),
});

export class ListQueryError extends Error {
  constructor(message, code = "INVALID_REQUEST") { super(message); this.statusCode = 400; this.code = code; }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const first = (v) => (Array.isArray(v) ? v[0] : v);

// Standard request parameters of the API contract -> the internal names used below:
//   sort_by -> sortBy, sort_order -> sortOrder, start_date -> dateFrom, end_date -> dateTo
// (the camelCase names keep working). Returns a copy; the request's query object is never modified.
export const standardizeQuery = (q = {}) => {
  const o = { ...q };
  for (const [from, to] of [["sort_by", "sortBy"], ["sort_order", "sortOrder"], ["start_date", "dateFrom"], ["end_date", "dateTo"]]) {
    if (o[from] !== undefined && o[to] === undefined) o[to] = o[from];
  }
  return o;
};

const CURSOR_MAX_LENGTH = 2048;
// Structural validation of the standard parameters, independent of any module. Used by the
// paginationValidator middleware (early 400) and again by runList. limit/page are clamped, not rejected.
export const validateStandardParams = (query) => {
  const q = standardizeQuery(query);
  const cursor = first(q.cursor);
  if (cursor !== undefined && String(cursor).length > CURSOR_MAX_LENGTH) throw new ListQueryError("Invalid cursor", "INVALID_CURSOR");
  const order = first(q.sortOrder) ?? first(q.sort);
  if (order !== undefined && order !== "" && !/^(asc|desc)$/i.test(String(order))) throw new ListQueryError("Invalid sort_order. Allowed: asc, desc");
  for (const [k, label] of [["dateFrom", "start_date"], ["dateTo", "end_date"]]) {
    const v = first(q[k]);
    if (v !== undefined && v !== "" && Number.isNaN(Date.parse(String(v)))) throw new ListQueryError(`${label} must be a valid date`);
  }
  const from = first(q.dateFrom), to = first(q.dateTo);
  if (from && to && Date.parse(String(from)) > Date.parse(String(to))) {
    throw new ListQueryError("start_date must not be after end_date", "INVALID_DATE_RANGE");
  }
  return q;
};

// ---- page / sort / search parameters --------------------------------------
export const parseListParams = (rawQuery, { defaultLimit, maxLimit, sortable = {}, defaultSort }) => {
  const query = standardizeQuery(rawQuery);
  const mode = query.cursor !== undefined ? "cursor" : (query.page !== undefined || query.limit !== undefined ? "offset" : "legacy");
  const paged = mode !== "legacy";
  let limit = num(first(query.limit), defaultLimit);
  if (limit > maxLimit) limit = maxLimit;
  const page = num(first(query.page), 1);
  const withTotalRaw = String(first(query.withTotal) ?? "").toLowerCase();
  const withTotal = withTotalRaw !== "false" && withTotalRaw !== "0";

  // sorting: whitelist only; default keeps the endpoint's historical order
  let sortCol = defaultSort.col, ascending = defaultSort.dir === "asc";
  const sortBy = first(query.sortBy);
  if (sortBy !== undefined && sortBy !== "") {
    if (!Object.prototype.hasOwnProperty.call(sortable, sortBy)) {
      throw new ListQueryError(`Invalid sortBy. Allowed: ${Object.keys(sortable).join(", ")}`);
    }
    sortCol = sortable[sortBy];
    // an explicit sort column without sort_order sorts DESC (the API default); the endpoint's own default sort keeps its direction
    ascending = defaultSort.col === sortCol ? defaultSort.dir === "asc" : false;
  }
  const sortOrder = first(query.sortOrder) ?? first(query.sort); // `sort=desc` is accepted as an alias
  if (sortOrder !== undefined && sortOrder !== "") {
    const so = String(sortOrder).toLowerCase();
    if (so !== "asc" && so !== "desc") throw new ListQueryError("Invalid sortOrder. Allowed: asc, desc");
    ascending = so === "asc";
  }

  let search = String(first(query.search) ?? first(query.q) ?? "").trim();
  if (search.length > 100) search = search.slice(0, 100);

  return { mode, paged, page, limit, offset: (page - 1) * limit, withTotal, sortCol, ascending, search };
};

// ---- typed filters --------------------------------------------------------
// spec: { param: { col, type } }  type: text | uuid | int | bool | in | dateFrom | dateTo
export const applyFilters = (q, query, spec = {}) => {
  for (const [param, def] of Object.entries(spec)) {
    const raw = first(query[param]);
    if (raw === undefined || raw === "") continue;
    const v = String(raw);
    const col = def.col || param;
    switch (def.type || "text") {
      case "text":
        if (v.length > 200) throw new ListQueryError(`${param} is too long`);
        q = q.eq(col, v); break;
      case "uuid":
        if (!UUID_RE.test(v)) throw new ListQueryError(`${param} must be a valid UUID`);
        q = q.eq(col, v); break;
      case "int": {
        if (!/^-?\d{1,12}$/.test(v)) throw new ListQueryError(`${param} must be an integer`);
        q = q.eq(col, Number(v)); break;
      }
      case "bool":
        if (!/^(true|false)$/i.test(v)) throw new ListQueryError(`${param} must be true or false`);
        q = q.eq(col, v.toLowerCase() === "true"); break;
      case "in": {
        const vals = v.split(",").map((s) => s.trim()).filter(Boolean);
        if (!vals.length || vals.length > 50 || vals.some((s) => s.length > 200)) throw new ListQueryError(`${param} must be 1-50 comma separated values`);
        q = q.in(col, vals); break;
      }
      case "leadStatus": { // normalised sales-lead status (see QueryBuilder.normalizedStatus)
        const ok = ["new", "contacted", "site_visit", "negotiation", "booked", "lost"];
        if (v.length > 200) throw new ListQueryError(`${param} is too long`);
        // a standard status matches the way the app groups legacy values; anything else keeps the old exact match
        q = ok.includes(v) ? q.normalizedStatus(col, [v]) : q.eq(col, v); break;
      }
      case "uuidList": {
        const vals = v.split(",").map((s) => s.trim()).filter(Boolean);
        if (!vals.length || vals.length > 50 || vals.some((s) => !UUID_RE.test(s))) throw new ListQueryError(`${param} must be 1-50 comma separated UUIDs`);
        q = q.in(col, vals); break;
      }
      case "openFollowUps": // only leads with a follow-up date that are neither booked nor lost
        if (!/^true$/i.test(v)) break;
        q = q.not(col, "is", null).normalizedStatus("status", ["booked", "lost"], true); break;
      case "dateBefore": // strictly before an instant
        if (Number.isNaN(Date.parse(v))) throw new ListQueryError(`${param} must be a valid date`);
        q = q.lt(col, v); break;
      case "dateFrom":
        if (Number.isNaN(Date.parse(v))) throw new ListQueryError(`${param} must be a valid date`);
        q = q.gte(col, v); break;
      case "dateTo": {
        if (Number.isNaN(Date.parse(v))) throw new ListQueryError(`${param} must be a valid date`);
        if (DATE_ONLY_RE.test(v)) { // a bare date means "through the end of that day"
          const next = new Date(`${v}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
          q = q.lt(col, next.toISOString());
        } else q = q.lte(col, v);
        break;
      }
      default: throw new Error(`unknown filter type ${def.type}`);
    }
  }
  return q;
};

// ---- metadata -------------------------------------------------------------
export const buildPagination = ({ page, limit, totalRecords, hasMore }) => {
  const known = totalRecords !== null && totalRecords !== undefined;
  const totalPages = known ? Math.ceil(totalRecords / limit) : null;
  const hasNextPage = known ? page < totalPages : Boolean(hasMore);
  return {
    page, limit,
    totalRecords: known ? totalRecords : null,
    totalPages,
    hasNextPage,
    has_more: hasNextPage,
    hasPreviousPage: page > 1,
    nextPage: hasNextPage ? page + 1 : null,
    previousPage: page > 1 ? page - 1 : null,
  };
};

const warned = new Set();
const markLegacy = (res, req, rows, cap) => {
  if (rows.length >= cap) {
    res.setHeader("X-Result-Truncated", "true");
    const key = req.baseUrl + (req.route?.path || req.path);
    if (!warned.has(key)) { warned.add(key); console.warn(`[pagination] legacy un-paged call hit the ${cap}-row cap on ${key}; send cursor/page + limit`); }
  }
};

const sendError = (res, err, next) => {
  if (err instanceof ListQueryError) return res.status(400).json({ success: false, message: err.message, code: err.code });
  return next(err);
};

// ---- signed, bound cursors -----------------------------------------------------
const stable = (v) =>
  JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.keys(val).sort().reduce((o, k) => ((o[k] = val[k]), o), {})
      : val
  );
const cursorKey = () =>
  crypto.createHmac("sha256", process.env.CURSOR_SECRET || process.env.JWT_SECRET || "fyiq-dev-only-cursor-key")
    .update("fyiq-cursor-v1").digest();
const sign = (b64) => crypto.createHmac("sha256", cursorKey()).update(b64).digest("base64url");

export const encodeCursor = (payload) => {
  const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${b64}.${sign(b64)}`;
};

// Verifies signature, expiry and that the cursor was issued for THIS tenant/user/endpoint/sort/filters.
export const decodeCursor = (token, expected) => {
  const bad = () => new ListQueryError("Invalid cursor", "INVALID_CURSOR");
  const parts = String(token).split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw bad();
  const want = Buffer.from(sign(parts[0])), got = Buffer.from(parts[1]);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw bad();
  let p;
  try { p = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { throw bad(); }
  if (typeof p !== "object" || p === null) throw bad();
  if (typeof p.x !== "number" || p.x < Math.floor(Date.now() / 1000)) throw new ListQueryError("Cursor expired; restart from the first page", "CURSOR_EXPIRED");
  for (const k of ["n", "e", "c", "d", "f", "u"]) if (p[k] !== expected[k]) throw new ListQueryError("Cursor does not match this request; restart from the first page", "INVALID_CURSOR");
  if (typeof p.i !== "string" || !UUID_RE.test(p.i)) throw bad();
  if (p.v !== null && typeof p.v !== "string") throw bad();
  return p;
};

// ---- column metadata (type + nullability) for keyset comparisons ---------------
const colCache = new Map();
const columnInfo = async (schema, table) => {
  const key = `${schema}.${table}`;
  const hit = colCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.cols;
  const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const { rows } = await pool.query(
    `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as notnull
       from pg_attribute a where a.attrelid = to_regclass($1) and a.attnum > 0 and not a.attisdropped`,
    [`${qi(schema)}.${qi(table)}`]
  );
  const cols = new Map(rows.map((r) => [r.name, { type: r.type, nullable: !r.notnull }]));
  colCache.set(key, { at: Date.now(), cols });
  return cols;
};

// The values a cursor is bound to. Built in ONE place so every paginated endpoint (query-builder lists and raw SQL
// alike) binds the same way: tenant schema, user, endpoint, sort column + direction, and a fingerprint of the
// filters / search / route parameters. A cursor issued for one binding is rejected for any other.
export const makeCursorBind = (req, { sortCol, ascending, fingerprintInput = {} }) => ({
  n: req.tenantSchema || req.user?.tenant_schema || (req.platformAdmin ? "platform" : "public"),
  e: req.baseUrl + (req.route?.path || req.path),
  c: sortCol, d: ascending ? "a" : "d",
  f: crypto.createHash("sha1").update(stable(fingerprintInput)).digest("hex").slice(0, 16),
  u: String(req.user?.id ?? req.platformAdmin?.id ?? ""),
});

// ---- reusable keyset pagination for module-specific SQL --------------------------------------------------
// For queries that cannot use the query builder (DISTINCT ON, UNION, hand-written joins). The module supplies
// the SQL with its own tenant / authorization conditions; this function adds the cursor condition, the
// ORDER BY, the LIMIT + 1, has_more and next_cursor.
//   baseSql   SELECT ... (no ORDER BY / LIMIT) using $1..$k; it must expose sortCol and idCol as columns
//   params    values for $1..$k (numbering is preserved; the helper appends its own after them)
//   sortCol / idCol   TRUSTED server-side identifiers (validated here, never user input)
//   sortType / idType TRUSTED SQL type names used to cast the cursor values (e.g. "timestamp with time zone", "uuid")
//   nullable  the sort column may be NULL (PostgreSQL's default null ordering is used)
//   cursor    the client's cursor ("start"/empty = first page); bind = makeCursorBind(...)
// Returns { rows, pagination: { limit, has_more, next_cursor, hasNextPage, nextCursor } }; the cursor comes
// from the last RETURNED row, never from the extra row. A failing query rejects with the database error.
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const TYPE_RE = /^[a-z][a-z0-9 ]*(\(\d+(, ?\d+)?\))?$/i;
export const paginateSql = async ({
  db, baseSql, params = [], sortCol, sortType, idCol = "id", idType = "uuid",
  ascending = false, nullable = false, limit, maxLimit, cursor = null, bind, ttlSeconds,
}) => {
  for (const n of [sortCol, idCol]) if (!IDENT_RE.test(String(n))) throw new Error(`paginateSql: unsafe identifier "${n}"`);
  for (const t of [sortType, idType]) if (!TYPE_RE.test(String(t))) throw new Error(`paginateSql: unsafe type "${t}"`);
  const cfg = paginationConfig();
  const max = Math.min(maxLimit ?? cfg.maxLimit, cfg.maxLimit);
  const lim = Math.min(num(limit, cfg.defaultLimit), max);
  const qParams = [...params];
  let where = "";
  if (cursor && cursor !== "start") {
    const cur = decodeCursor(cursor, bind);
    const k = buildKeysetClause({ col: sortCol, colType: sortType, idCol, idType, asc: ascending, nullable, value: cur.v, id: cur.i }, qParams.length + 1);
    qParams.push(...k.values);
    where = ` WHERE ${k.sql}`;
  }
  const dir = ascending ? "ASC" : "DESC";
  qParams.push(lim + 1);
  const sql = `SELECT t.*, t."${sortCol}"::text AS "__cursor_t" FROM (${baseSql}) t${where} ORDER BY t."${sortCol}" ${dir}, t."${idCol}" ${dir} LIMIT $${qParams.length}`;
  const { rows } = await db.query(sql, qParams);
  const hasMore = rows.length > lim;
  const pageRows = hasMore ? rows.slice(0, lim) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last
    ? encodeCursor({ ...bind, v: last.__cursor_t ?? null, i: last[idCol], x: Math.floor(Date.now() / 1000) + (ttlSeconds ?? cfg.cursorTtlSeconds) })
    : null;
  return {
    rows: pageRows.map(({ __cursor_t, ...r }) => r),
    pagination: { limit: lim, has_more: hasMore, next_cursor: nextCursor, hasNextPage: hasMore, nextCursor },
  };
};

// ---- the list runner ---------------------------------------------------------------
// spec: {
//   db(req)                    -> schema-scoped client (tenantDb / publicDb)                  [required]
//   table, select              select is a column list; `columns` (optional) is a leaner list used in cursor mode
//   scope(q, req, ctx)         mandatory restriction (tenant-user ownership, is_employee=false ...)
//   prepare(req, res)          authorization / lookups first: false = response sent, {empty:true}, or a context
//   filters {param:{col,type}} search [text cols]  sortable {param: col}
//   defaultSort {col, dir}     tie (unique column, default 'id')
//   pageSize {default,max}     legacyMax (cap for un-paged calls)
//   transform(rows, req) (may be async)   respond(rows, pagination|null, req)
// }
export const runList = async (req, res, next, spec) => {
  try {
    const query = validateStandardParams(req.query); // standardised copy of query (sort_by, start_date, ... mapped)
    const cfg = paginationConfig();
    const maxLimit = Math.min(spec.pageSize?.max ?? cfg.maxLimit, cfg.maxLimit);
    const defaultLimit = Math.min(spec.pageSize?.default ?? cfg.defaultLimit, maxLimit);
    const p = parseListParams(query, {
      defaultLimit, maxLimit, sortable: spec.sortable, defaultSort: spec.defaultSort,
    });
    const tie = spec.tie || "id";
    const legacyCap = spec.legacyMax ?? cfg.legacyMax; // endpoints that were already capped keep their cap
    const ctx = spec.prepare ? await spec.prepare(req, res) : undefined;
    if (ctx === false) return;
    const emptyList = ctx && ctx.empty === true;
    const build = () => {
      let q = spec.db(req).from(spec.table);
      if (spec.scope) q = spec.scope(q, req, ctx);
      q = applyFilters(q, query, spec.filters);
      if (spec.search?.length && p.search) q = q.search(spec.search, p.search);
      return q;
    };
    const send = (out, pagination) =>
      res.status(200).json(spec.respond ? spec.respond(out, pagination, req) : { success: true, count: out.length, data: out, ...(pagination ? { pagination } : {}) });

    if (emptyList) {
      const empty = p.mode === "cursor"
        ? { limit: p.limit, has_more: false, next_cursor: null, hasNextPage: false, nextCursor: null }
        : p.paged ? buildPagination({ page: p.page, limit: p.limit, totalRecords: 0, hasMore: false }) : null;
      return send([], empty);
    }

    // ---------------- cursor (keyset) mode ----------------
    if (p.mode === "cursor") {
      const schema = spec.db(req)._schema;
      const info = await columnInfo(schema, spec.table);
      const sc = info.get(p.sortCol), tc = info.get(tie);
      if (!sc || !tc) throw new ListQueryError("This sort order is not available with cursor pagination");
      const bind = makeCursorBind(req, {
        sortCol: p.sortCol, ascending: p.ascending,
        fingerprintInput: {
          f: Object.keys(spec.filters || {}).sort().map((k) => [k, String(first(query[k]) ?? "")]),
          q: p.search, r: req.params || {},
        },
      });
      let q = build().select(spec.columns || spec.select || "*").cursorText(p.sortCol).order(p.sortCol, { ascending: p.ascending });
      if (p.sortCol !== tie) q = q.thenOrder(tie, { ascending: p.ascending });
      const raw = String(first(query.cursor) ?? "");
      if (raw && raw !== "start") {
        const cur = decodeCursor(raw, bind);
        q = q.keyset({ col: p.sortCol, colType: sc.type, idCol: tie, idType: tc.type, asc: p.ascending, nullable: sc.nullable, value: cur.v, id: cur.i });
      }
      // fetch one extra row to learn whether another page exists
      const wantTotal = String(first(query.withTotal) ?? "").toLowerCase() === "true";
      const countQ = wantTotal ? build().select("id", { count: "exact", head: true }) : null;
      const [dataRes, countRes] = await Promise.all([q.limit(p.limit + 1), countQ]);
      if (dataRes.error) throw dataRes.error;
      if (countRes?.error) throw countRes.error;
      const fetched = dataRes.data;
      const hasMore = fetched.length > p.limit;
      const pageRows = hasMore ? fetched.slice(0, p.limit) : fetched;
      const last = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && last
        ? encodeCursor({ ...bind, v: last.__cursor_t ?? null, i: last[tie], x: Math.floor(Date.now() / 1000) + cfg.cursorTtlSeconds })
        : null;
      const rows = pageRows.map(({ __cursor_t, ...r }) => r);
      const out = spec.transform ? await spec.transform(rows, req) : rows;
      const pagination = { limit: p.limit, has_more: hasMore, next_cursor: nextCursor, hasNextPage: hasMore, nextCursor };
      if (wantTotal) pagination.totalRecords = countRes.count;
      return send(out, pagination);
    }

    let dataQ = build().select(spec.select || "*").order(p.sortCol, { ascending: p.ascending });
    if (p.sortCol !== tie) dataQ = dataQ.thenOrder(tie, { ascending: p.ascending });

    // ---------------- legacy (no paging parameters) ----------------
    if (!p.paged) {
      const { data, error } = await dataQ.limit(legacyCap);
      if (error) throw error;
      const rows = spec.transform ? await spec.transform(data, req) : data;
      markLegacy(res, req, data, legacyCap);
      return send(rows, null);
    }

    // ---------------- offset mode ----------------
    if (cfg.maxOffset > 0 && p.offset > cfg.maxOffset) {
      throw new ListQueryError(`page is too deep for offset pagination (limit ${cfg.maxOffset} rows); use cursor pagination (?cursor=start&limit=${p.limit})`, "OFFSET_TOO_DEEP");
    }
    // fetch one extra row when no exact total is requested, to learn whether another page exists
    dataQ = dataQ.range(p.offset, p.offset + p.limit - (p.withTotal ? 1 : 0));
    const countQ = p.withTotal ? build().select("id", { count: "exact", head: true }) : null;
    const [dataRes, countRes] = await Promise.all([dataQ, countQ]);
    if (dataRes.error) throw dataRes.error;
    if (countRes?.error) throw countRes.error;

    let rows = dataRes.data;
    let hasMore = false;
    if (!p.withTotal && rows.length > p.limit) { hasMore = true; rows = rows.slice(0, p.limit); }
    const pagination = buildPagination({ page: p.page, limit: p.limit, totalRecords: p.withTotal ? countRes.count : null, hasMore });
    const out = spec.transform ? await spec.transform(rows, req) : rows;
    return send(out, pagination);
  } catch (err) {
    return sendError(res, err, next);
  }
};

// Back-compat names: the six history endpoints used a separate keyset runner before cursor mode became
// part of runList. They behave identically now (cursor mode is selected by the `cursor` parameter).
export const runKeysetList = runList;
export const wantsCursor = (query) => query.cursor !== undefined;
