// Unit tests of the centralized pagination service. No database, no server: SQL is checked as text against a
// fake `db.query`, and request handling against fake req/res objects.
import test from "node:test";
import assert from "node:assert/strict";

const P = await import("../../src/utils/pagination.js");
const { buildKeysetClause } = await import("../../src/utils/queryBuilder.js");
const { paginationValidator } = await import("../../src/middleware/paginationValidator.js");
const { standardizeQuery, validateStandardParams, parseListParams, applyFilters, buildPagination, encodeCursor, decodeCursor, paginateSql, makeCursorBind, ListQueryError } = P;

const OPTS = { defaultLimit: 50, maxLimit: 100, sortable: { created_at: "created_at", plot_number: "plot_number", total_price: "total_price" }, defaultSort: { col: "created_at", dir: "desc" } };
const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const throwsList = (fn, code) => assert.throws(fn, (e) => e instanceof ListQueryError && e.statusCode === 400 && (!code || e.code === code));

// ---- standard parameter names -------------------------------------------------------------------------------
test("standardizeQuery maps sort_by / sort_order / start_date / end_date and never mutates the request", () => {
  const q = { sort_by: "plot_number", sort_order: "asc", start_date: "2026-01-01", end_date: "2026-01-31", status: "Sold" };
  const o = standardizeQuery(q);
  assert.equal(o.sortBy, "plot_number");
  assert.equal(o.sortOrder, "asc");
  assert.equal(o.dateFrom, "2026-01-01");
  assert.equal(o.dateTo, "2026-01-31");
  assert.equal(o.status, "Sold");
  assert.equal(q.sortBy, undefined, "input object untouched");
  assert.equal(standardizeQuery({ sortBy: "a", sort_by: "b" }).sortBy, "a", "an explicit camelCase name wins");
  assert.deepEqual(standardizeQuery(undefined), {});
});

// ---- limit, cursor, sort parameters ---------------------------------------------------------------------------
test("limit: default 50, minimum 1, maximum enforced, junk values fall back safely", () => {
  assert.equal(parseListParams({}, OPTS).limit, 50);
  assert.equal(parseListParams({ limit: "10" }, OPTS).limit, 10);
  assert.equal(parseListParams({ limit: "100000" }, OPTS).limit, 100);
  for (const v of ["0", "-5", "abc", "", "1.5e3x", null, undefined]) {
    const l = parseListParams({ limit: v }, OPTS).limit;
    assert.ok(l >= 1 && l <= 100, `limit=${v} -> ${l}`);
  }
  assert.equal(parseListParams({ limit: ["7", "9"] }, OPTS).limit, 7, "repeated params use the first value");
});

test("mode selection: legacy / offset / cursor", () => {
  assert.equal(parseListParams({}, OPTS).mode, "legacy");
  assert.equal(parseListParams({ limit: "5" }, OPTS).mode, "offset");
  assert.equal(parseListParams({ page: "2" }, OPTS).mode, "offset");
  assert.equal(parseListParams({ cursor: "start" }, OPTS).mode, "cursor");
  assert.equal(parseListParams({ cursor: "start", page: "3" }, OPTS).mode, "cursor", "cursor wins");
});

test("sorting: whitelist only; default order; DESC is the default for an explicit sort_by", () => {
  const d = parseListParams({}, OPTS);
  assert.deepEqual([d.sortCol, d.ascending], ["created_at", false]);
  const a = parseListParams({ sort_by: "plot_number" }, OPTS);
  assert.deepEqual([a.sortCol, a.ascending], ["plot_number", false], "sort_by without sort_order is DESC");
  assert.equal(parseListParams({ sort_by: "plot_number", sort_order: "ASC" }, OPTS).ascending, true, "case-insensitive");
  assert.equal(parseListParams({ sortBy: "plot_number", sortOrder: "asc" }, OPTS).ascending, true, "camelCase still works");
  assert.equal(parseListParams({ sortBy: "plot_number", sort: "asc" }, OPTS).ascending, true, "`sort` alias");
  assert.equal(parseListParams({ sort_order: "asc" }, OPTS).sortCol, "created_at", "order alone keeps the default column");
  const asc = parseListParams({}, { ...OPTS, defaultSort: { col: "created_at", dir: "asc" } });
  assert.equal(asc.ascending, true, "an endpoint's own ascending default is kept");
  for (const bad of ["password", "created_at;drop table x", "created_at desc, (select 1)", '"id"', "constructor", "__proto__", ""]) {
    if (bad === "") continue;
    throwsList(() => parseListParams({ sort_by: bad }, OPTS));
  }
  throwsList(() => parseListParams({ sort_order: "sideways" }, OPTS));
});

test("search: trimmed, capped at 100 characters, q is an alias", () => {
  assert.equal(parseListParams({ search: "  raju  " }, OPTS).search, "raju");
  assert.equal(parseListParams({ q: "milk" }, OPTS).search, "milk");
  assert.equal(parseListParams({ search: "x".repeat(500) }, OPTS).search.length, 100);
  assert.equal(parseListParams({}, OPTS).search, "");
});

test("validateStandardParams: dates, date range, sort order, cursor length", () => {
  assert.doesNotThrow(() => validateStandardParams({}));
  assert.doesNotThrow(() => validateStandardParams({ start_date: "2026-01-01", end_date: "2026-01-31", sort_order: "desc", limit: "50", cursor: "start" }));
  assert.doesNotThrow(() => validateStandardParams({ start_date: "2026-01-31", end_date: "2026-01-31" }), "a single-day range is valid");
  throwsList(() => validateStandardParams({ start_date: "not-a-date" }));
  throwsList(() => validateStandardParams({ end_date: "2026-13-45" }));
  throwsList(() => validateStandardParams({ start_date: "2026-02-01", end_date: "2026-01-01" }), "INVALID_DATE_RANGE");
  throwsList(() => validateStandardParams({ dateFrom: "2026-02-01", dateTo: "2026-01-01" }), "INVALID_DATE_RANGE");
  throwsList(() => validateStandardParams({ sort_order: "up" }));
  throwsList(() => validateStandardParams({ cursor: "x".repeat(3000) }), "INVALID_CURSOR");
});

// ---- filters ---------------------------------------------------------------------------------------------------
const fakeQuery = () => { const calls = []; const q = new Proxy({}, { get: (_t, op) => (...args) => (calls.push([op, ...args]), q) }); return { q, calls }; };
test("applyFilters: typed, validated, parameterised; never builds SQL itself", () => {
  const spec = { id: { type: "uuid" }, n: { type: "int" }, flag: { type: "bool" }, kinds: { type: "in" }, status: {}, dateFrom: { col: "d", type: "dateFrom" }, dateTo: { col: "d", type: "dateTo" } };
  const { q, calls } = fakeQuery();
  applyFilters(q, { id: UUID_A, n: "42", flag: "TRUE", kinds: "a, b,c", status: "Sold", dateFrom: "2026-01-01", dateTo: "2026-01-31" }, spec);
  assert.deepEqual(calls.find((c) => c[0] === "eq" && c[1] === "id"), ["eq", "id", UUID_A]);
  assert.deepEqual(calls.find((c) => c[1] === "n"), ["eq", "n", 42]);
  assert.deepEqual(calls.find((c) => c[1] === "flag"), ["eq", "flag", true]);
  assert.deepEqual(calls.find((c) => c[0] === "in"), ["in", "kinds", ["a", "b", "c"]]);
  assert.deepEqual(calls.find((c) => c[1] === "d" && c[0] === "gte"), ["gte", "d", "2026-01-01"]);
  const end = calls.find((c) => c[1] === "d" && c[0] === "lt");
  assert.equal(end[2], "2026-02-01T00:00:00.000Z", "a bare end date includes the whole day (exclusive next day)");
  const none = fakeQuery(); applyFilters(none.q, { id: "", status: undefined }, spec); assert.equal(none.calls.length, 0, "empty values add nothing");
  for (const bad of [{ id: "nope" }, { n: "1.5" }, { n: "9".repeat(20) }, { flag: "maybe" }, { kinds: "a,".repeat(60) }, { status: "x".repeat(201) }, { dateFrom: "zzz" }]) {
    throwsList(() => applyFilters(fakeQuery().q, bad, spec), undefined);
  }
  const ts = fakeQuery(); applyFilters(ts.q, { dateTo: "2026-01-31T10:00:00Z" }, spec);
  assert.equal(ts.calls[0][0], "lte", "a timestamp end is inclusive");
});

// ---- cursors -----------------------------------------------------------------------------------------------------
const BIND = { n: "tenant_a", e: "/api/plots", c: "created_at", d: "d", f: "abc123", u: UUID_A };
const goodCursor = (over = {}) => encodeCursor({ ...BIND, v: "2026-11-27 10:00:00.123456+00", i: UUID_B, x: Math.floor(Date.now() / 1000) + 600, ...over });
test("cursor: round trip returns the exact stored position", () => {
  const p = decodeCursor(goodCursor(), BIND);
  assert.equal(p.v, "2026-11-27 10:00:00.123456+00", "microseconds survive (text, not a JS Date)");
  assert.equal(p.i, UUID_B);
  assert.equal(decodeCursor(goodCursor({ v: null }), BIND).v, null, "a NULL sort value is representable");
});
test("cursor: tampered, truncated, unsigned and malformed cursors are rejected", () => {
  const good = goodCursor();
  const [pl, sig] = good.split(".");
  const evil = Buffer.from(JSON.stringify({ ...BIND, v: "2001-01-01", i: UUID_B, x: 9999999999 })).toString("base64url");
  for (const c of [`${evil}.${sig}`, pl, `${pl}.${sig.slice(0, -2)}AA`, good.slice(0, 30), "", ".", "a.b", "a.b.c", `${pl}.${pl}`, "💥", null, undefined]) {
    throwsList(() => decodeCursor(c, BIND), "INVALID_CURSOR");
  }
});
test("cursor: expired cursors are rejected with CURSOR_EXPIRED", () => {
  throwsList(() => decodeCursor(goodCursor({ x: Math.floor(Date.now() / 1000) - 1 }), BIND), "CURSOR_EXPIRED");
});
test("cursor: bound to tenant, user, endpoint, sort column, direction and filters", () => {
  const c = goodCursor();
  for (const k of ["n", "e", "c", "d", "f", "u"]) throwsList(() => decodeCursor(c, { ...BIND, [k]: "other" }), "INVALID_CURSOR");
  assert.doesNotThrow(() => decodeCursor(c, BIND));
});
test("cursor: position values are type-checked", () => {
  throwsList(() => decodeCursor(goodCursor({ i: "not-a-uuid" }), BIND), "INVALID_CURSOR");
  throwsList(() => decodeCursor(goodCursor({ i: 42 }), BIND), "INVALID_CURSOR");
  throwsList(() => decodeCursor(goodCursor({ v: { $ne: 1 } }), BIND), "INVALID_CURSOR");
  throwsList(() => decodeCursor(goodCursor({ x: "soon" }), BIND), "CURSOR_EXPIRED");
});

// ---- response metadata ---------------------------------------------------------------------------------------------
test("buildPagination: exact totals, unknown totals, empty", () => {
  assert.deepEqual(buildPagination({ page: 1, limit: 50, totalRecords: 120, hasMore: false }), {
    page: 1, limit: 50, totalRecords: 120, totalPages: 3, hasNextPage: true, has_more: true, hasPreviousPage: false, nextPage: 2, previousPage: null });
  const last = buildPagination({ page: 3, limit: 50, totalRecords: 120, hasMore: false });
  assert.equal(last.hasNextPage, false); assert.equal(last.nextPage, null); assert.equal(last.previousPage, 2);
  const unknown = buildPagination({ page: 1, limit: 10, totalRecords: null, hasMore: true });
  assert.equal(unknown.totalPages, null); assert.equal(unknown.hasNextPage, true);
  const empty = buildPagination({ page: 1, limit: 10, totalRecords: 0, hasMore: false });
  assert.deepEqual([empty.totalPages, empty.hasNextPage, empty.nextPage], [0, false, null]);
});

// ---- keyset SQL --------------------------------------------------------------------------------------------------------
test("keyset clause: direction, nullable columns, NULL cursor values, numbering", () => {
  const base = { col: "created_at", colType: "timestamp with time zone", idCol: "id", idType: "uuid" };
  const desc = buildKeysetClause({ ...base, asc: false, value: "V", id: "I" }, 3);
  assert.equal(desc.sql, `("created_at", "id") < ($3::timestamp with time zone, $4::uuid)`);
  assert.deepEqual([desc.values, desc.nextIdx], [["V", "I"], 5]);
  const asc = buildKeysetClause({ ...base, asc: true, value: "V", id: "I" }, 1);
  assert.equal(asc.sql, `("created_at", "id") > ($1::timestamp with time zone, $2::uuid)`);
  const ascNull = buildKeysetClause({ ...base, asc: true, nullable: true, value: "V", id: "I" }, 1);
  assert.equal(ascNull.sql, `(("created_at", "id") > ($1::timestamp with time zone, $2::uuid) OR "created_at" IS NULL)`, "NULLs sort last in ASC, so they are still ahead");
  const descNull = buildKeysetClause({ ...base, asc: false, nullable: true, value: "V", id: "I" }, 1);
  assert.equal(descNull.sql, `("created_at", "id") < ($1::timestamp with time zone, $2::uuid)`, "NULLs sort first in DESC, already passed");
  const cNullAsc = buildKeysetClause({ ...base, asc: true, nullable: true, value: null, id: "I" }, 7);
  assert.equal(cNullAsc.sql, `("created_at" IS NULL AND "id" > $7::uuid)`); assert.deepEqual([cNullAsc.values, cNullAsc.nextIdx], [["I"], 8]);
  const cNullDesc = buildKeysetClause({ ...base, asc: false, nullable: true, value: null, id: "I" }, 1);
  assert.equal(cNullDesc.sql, `(("created_at" IS NULL AND "id" < $1::uuid) OR "created_at" IS NOT NULL)`);
  const sameCol = buildKeysetClause({ col: "id", colType: "uuid", idCol: "id", idType: "uuid", asc: false, value: "V", id: "V" }, 1);
  assert.equal(sameCol.sql, `"id" < $1::uuid`, "sorting by the unique column needs no tie-breaker");
  assert.ok(!/V|I\b/.test(desc.sql.replace(/\$\d|::[a-z ]+|"[a-z_]+"/g, "")), "values never appear in the SQL text");
});

// ---- raw SQL pagination ------------------------------------------------------------------------------------------------
const fakeDb = (rows = [], fail) => { const log = []; return { log, query: async (sql, params) => { log.push({ sql, params }); if (fail) throw fail; return { rows }; } }; };
const row = (n, ts) => ({ id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name: `r${n}`, created_at: ts ?? new Date(), __cursor_t: `2026-11-27 10:00:0${n % 10}.000001+00` });
const BASE = 'SELECT id, name, created_at FROM "tenant_a".farmers WHERE status = $1 AND owner = $2';
const baseArgs = (over = {}) => ({ db: fakeDb([]), baseSql: BASE, params: ["active", "u1"], sortCol: "created_at", sortType: "timestamp with time zone", idCol: "id", idType: "uuid", ascending: false, limit: 3, cursor: "start", bind: BIND, ...over });

test("paginateSql: first page fetches limit + 1, no cursor condition, keeps the caller's parameters", async () => {
  const db = fakeDb([row(1), row(2), row(3)]);
  const out = await paginateSql(baseArgs({ db }));
  const { sql, params } = db.log[0];
  assert.deepEqual(params, ["active", "u1", 4], "$1 and $2 preserved; limit + 1 appended as $3");
  assert.match(sql, /FROM \(SELECT id, name, created_at FROM "tenant_a"\.farmers WHERE status = \$1 AND owner = \$2\) t ORDER BY t\."created_at" DESC, t\."id" DESC LIMIT \$3$/);
  assert.ok(!/WHERE \(/.test(sql.split(") t")[1]), "no keyset condition on the first page");
  assert.equal(out.rows.length, 3);
  assert.deepEqual(out.pagination, { limit: 3, has_more: false, next_cursor: null, hasNextPage: false, nextCursor: null });
  assert.ok(!("__cursor_t" in out.rows[0]), "the helper column is stripped from the rows");
});
test("paginateSql: has_more, and next_cursor is built from the last RETURNED row, not the extra one", async () => {
  const rows = [row(1), row(2), row(3), row(4)]; // limit 3 -> the 4th is the look-ahead row
  const out = await paginateSql(baseArgs({ db: fakeDb(rows) }));
  assert.equal(out.rows.length, 3);
  assert.equal(out.pagination.has_more, true);
  const cur = decodeCursor(out.pagination.next_cursor, BIND);
  assert.equal(cur.i, rows[2].id, "cursor points at row 3");
  assert.equal(cur.v, rows[2].__cursor_t, "exact database text of row 3's sort value");
  assert.notEqual(cur.i, rows[3].id);
});
test("paginateSql: next page adds the keyset condition after the caller's parameters", async () => {
  const first = await paginateSql(baseArgs({ db: fakeDb([row(1), row(2), row(3), row(4)]) }));
  const db = fakeDb([row(4)]);
  await paginateSql(baseArgs({ db, cursor: first.pagination.next_cursor }));
  const { sql, params } = db.log[0];
  assert.match(sql, /\) t WHERE \("created_at", "id"\) < \(\$3::timestamp with time zone, \$4::uuid\) ORDER BY .* LIMIT \$5$/);
  assert.equal(params.length, 5);
  assert.deepEqual(params.slice(0, 2), ["active", "u1"]);
  assert.equal(params[4], 4);
});
test("paginateSql: ascending order flips the comparison and the ORDER BY; nullable ASC keeps the NULL block", async () => {
  const mk = (asc, nullable) => paginateSql(baseArgs({ db: fakeDb([row(1), row(2), row(3), row(4)]), ascending: asc, nullable }));
  const a = await mk(true, true);
  const db = fakeDb([]);
  await paginateSql(baseArgs({ db, ascending: true, nullable: true, cursor: a.pagination.next_cursor, bind: { ...BIND, d: "a" } }).constructor === Object ? baseArgs({ db, ascending: true, nullable: true, cursor: encodeCursor({ ...BIND, d: "a", v: "V", i: UUID_B, x: Math.floor(Date.now() / 1000) + 60 }), bind: { ...BIND, d: "a" } }) : {});
  const { sql } = db.log[0];
  assert.match(sql, /ORDER BY t\."created_at" ASC, t\."id" ASC/);
  assert.match(sql, /\(\("created_at", "id"\) > \(\$3::timestamp with time zone, \$4::uuid\) OR "created_at" IS NULL\)/);
});
test("paginateSql: empty result and exactly-limit result", async () => {
  const empty = await paginateSql(baseArgs({ db: fakeDb([]) }));
  assert.deepEqual([empty.rows, empty.pagination.has_more, empty.pagination.next_cursor], [[], false, null]);
  const exact = await paginateSql(baseArgs({ db: fakeDb([row(1), row(2), row(3)]) }));
  assert.equal(exact.pagination.has_more, false, "exactly limit rows: nothing further");
});
test("paginateSql: limit is clamped to 1..max", async () => {
  for (const [given, want] of [[undefined, 50], [0, 50], ["abc", 50], [-3, 50], [1, 1], [100000, 100]]) {
    const db = fakeDb([]);
    await paginateSql(baseArgs({ db, limit: given }));
    assert.equal(db.log[0].params.at(-1), want + 1, `limit=${given}`);
  }
});
test("paginateSql: cursor problems stop before any query reaches the database", async () => {
  const bad = ["garbage", goodCursor({ n: "tenant_b" }), goodCursor({ x: 1 }), goodCursor({ c: "name" })];
  for (const c of bad) {
    const db = fakeDb([]);
    await assert.rejects(paginateSql(baseArgs({ db, cursor: c })), (e) => e instanceof ListQueryError);
    assert.equal(db.log.length, 0, "no SQL was executed");
  }
});
test("paginateSql: hostile cursor values and identifiers never reach the SQL text", async () => {
  const evil = "2026-01-01'; DROP TABLE farmers; --";
  const db = fakeDb([]);
  await paginateSql(baseArgs({ db, cursor: goodCursor({ v: evil }) }));
  assert.ok(!db.log[0].sql.includes("DROP TABLE"), "the value is a bound parameter");
  assert.ok(db.log[0].params.includes(evil));
  for (const bad of [{ sortCol: "created_at; DROP" }, { idCol: 'id" --' }, { sortType: "text); --" }, { idType: "uuid'" }, { sortCol: "Created At" }]) {
    await assert.rejects(paginateSql(baseArgs(bad)), /unsafe/);
  }
});
test("paginateSql: a database failure propagates unchanged (no partial data, no swallowed error)", async () => {
  const boom = Object.assign(new Error("connection terminated unexpectedly"), { code: "08006" });
  await assert.rejects(paginateSql(baseArgs({ db: fakeDb([], boom) })), (e) => e === boom);
  const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
  await assert.rejects(paginateSql(baseArgs({ db: fakeDb([], timeout) })), (e) => e.code === "57014");
});
test("paginateSql: concurrent calls do not share state", async () => {
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => paginateSql(baseArgs({ db: fakeDb([row(i), row(i + 1), row(i + 2), row(i + 3)]), limit: 3 }))));
  assert.ok(results.every((r) => r.rows.length === 3 && r.pagination.has_more));
  assert.equal(new Set(results.map((r) => r.pagination.next_cursor)).size > 1, true);
});

// ---- cursor binding --------------------------------------------------------------------------------------------------------
test("makeCursorBind: tenant, user, endpoint, sort and filters", () => {
  const req = { tenantSchema: "t1", user: { id: UUID_A }, baseUrl: "", route: { path: "/api/plots" }, path: "/api/plots" };
  const b = makeCursorBind(req, { sortCol: "created_at", ascending: false, fingerprintInput: { q: "x" } });
  assert.deepEqual([b.n, b.u, b.e, b.c, b.d], ["t1", UUID_A, "/api/plots", "created_at", "d"]);
  assert.notEqual(b.f, makeCursorBind(req, { sortCol: "created_at", ascending: false, fingerprintInput: { q: "y" } }).f, "different search -> different binding");
  assert.equal(makeCursorBind(req, { sortCol: "created_at", ascending: true }).d, "a");
  assert.equal(makeCursorBind({ platformAdmin: { id: "p1" }, baseUrl: "", path: "/x" }, { sortCol: "c", ascending: true }).n, "platform");
  assert.equal(makeCursorBind({ baseUrl: "", path: "/x" }, { sortCol: "c", ascending: true }).n, "public");
});

// ---- validation middleware ----------------------------------------------------------------------------------------------------
const runMw = (req) => { const out = { status: null, body: null, nexted: false, err: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  paginationValidator({ method: "GET", query: {}, ...req }, res, (e) => { out.nexted = true; out.err = e ?? null; }); return out; };
test("paginationValidator: passes ordinary requests, rejects malformed standard parameters with a 400", () => {
  assert.equal(runMw({ query: {} }).nexted, true);
  assert.equal(runMw({ query: { farm_token: "abc" } }).nexted, true, "unrelated query parameters are ignored");
  assert.equal(runMw({ query: { limit: "50", cursor: "start", sort_by: "x", sort_order: "desc", start_date: "2026-01-01", end_date: "2026-01-31" } }).nexted, true);
  for (const q of [{ sort_order: "up" }, { start_date: "bad" }, { start_date: "2026-02-01", end_date: "2026-01-01" }, { cursor: "x".repeat(5000) }]) {
    const r = runMw({ query: q });
    assert.equal(r.status, 400); assert.equal(r.body.success, false); assert.ok(r.body.code); assert.equal(r.nexted, false);
  }
  assert.equal(runMw({ method: "POST", query: { sort_order: "up" } }).nexted, true, "only GET requests are validated");
});
