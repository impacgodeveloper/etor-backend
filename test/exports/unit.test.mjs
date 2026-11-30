// Unit tests for the export engine: no server, no Redis. Uses temp folders, fake database clients and the real writers.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";

const { csvCell, CsvWriter } = await import("../../src/exports/writers/csvWriter.js");
const { XlsxWriter } = await import("../../src/exports/writers/xlsxWriter.js");
const { validatePaymentFilters, paymentsModule } = await import("../../src/exports/modules/payments.js");
const { getExportModule } = await import("../../src/exports/modules/index.js");
const { requestHash, toPublicJob, jobTable } = await import("../../src/exports/jobStore.js");
const { createExportStorage } = await import("../../src/exports/storage.js");
const { ExportError, toSafeError } = await import("../../src/exports/errors.js");
const { loadExportConfig } = await import("../../src/exports/config.js");
const { buildNotification } = await import("../../src/exports/notifications.js");
const { createExportService } = await import("../../src/exports/exportService.js");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fyiq-exp-"));
const UUID = "11111111-1111-4111-8111-111111111111";
const UUID2 = "22222222-2222-4222-8222-222222222222";

// ---- CSV -----------------------------------------------------------------------------------------------------------------
test("csvCell: quoting, doubled quotes, newlines, nulls, dates, numbers", () => {
  assert.equal(csvCell("plain", "text"), "plain");
  assert.equal(csvCell("a,b", "text"), '"a,b"');
  assert.equal(csvCell('say "hi"', "text"), '"say ""hi"""');
  assert.equal(csvCell("line1\nline2", "text"), '"line1\nline2"');
  assert.equal(csvCell("cr\rx", "text"), '"cr\rx"');
  assert.equal(csvCell(null, "text"), "");
  assert.equal(csvCell(undefined, "money"), "");
  assert.equal(csvCell(new Date("2026-01-02T03:04:05.678Z"), "datetime"), "2026-01-02T03:04:05.678Z");
  assert.equal(csvCell(new Date("nope"), "datetime"), "");
  assert.equal(csvCell("-600000.00", "money"), "-600000.00", "numbers are never altered by the formula guard");
  assert.equal(csvCell(12, "money"), "12");
  assert.equal(csvCell("ünï€ 😀 मराठी", "text"), "ünï€ 😀 मराठी");
});
test("csvCell: formula-injection guard only on text cells", () => {
  for (const evil of ["=HYPERLINK(\"x\")", "+1+1", "-2+3", "@SUM(A1)", "\tTAB"]) {
    assert.ok(csvCell(evil, "text").replace(/^"/, "").startsWith("'"), `guarded: ${evil}`);
  }
  assert.equal(csvCell("-5", "money"), "-5");
  assert.equal(csvCell("normal - text", "text"), "normal - text");
});

test("CsvWriter: BOM, CRLF, header, large write with back-pressure, exact content", async () => {
  const dir = tmp(); const f = path.join(dir, "a.csv");
  const cols = [{ key: "id", header: "ID", type: "text" }, { key: "note", header: "Note, with comma", type: "text" }, { key: "amt", header: "Amount", type: "money" }];
  const w = new CsvWriter(f, cols, { chunkBytes: 1024 });
  const rows = Array.from({ length: 20000 }, (_, i) => ({ id: `r${i}`, note: i % 3 === 0 ? `a,"b"\nc ${i}` : `n${i}`, amt: `${i}.50` }));
  await w.writeRows(rows.slice(0, 10000)); await w.writeRows(rows.slice(10000)); await w.close();
  const text = fs.readFileSync(f, "utf8");
  assert.ok(text.startsWith("\uFEFFID,\"Note, with comma\",Amount\r\n"));
  assert.equal(w.rowsWritten, 20000);
  // parse back with a tiny RFC-4180 reader and compare
  const parsed = []; let field = "", row = [], q = false;
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\r") { /* skip */ } else if (ch === "\n") { row.push(field); parsed.push(row); row = []; field = ""; } else field += ch;
  }
  assert.equal(parsed.length, 20001);
  assert.deepEqual(parsed[1], ["r0", 'a,"b"\nc 0', "0.50"]);
  assert.deepEqual(parsed[20000], ["r19999", "n19999", "19999.50"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- XLSX ----------------------------------------------------------------------------------------------------------------
test("XlsxWriter: streams rows, splits worksheets at the row limit, never drops a row, keeps types", async () => {
  const dir = tmp(); const f = path.join(dir, "a.xlsx");
  const cols = [
    { key: "id", header: "ID", type: "text" }, { key: "d", header: "Date", type: "datetime" },
    { key: "amt", header: "Amount", type: "money" }, { key: "n", header: "Note", type: "text" },
  ];
  const w = new XlsxWriter(f, cols, { title: "Payments", maxRows: 11 }); // header + 10 rows per sheet
  const rows = Array.from({ length: 35 }, (_, i) => ({ id: `r${i}`, d: new Date(Date.UTC(2026, 0, 1 + i)), amt: i % 2 ? `-${i}.25` : `${i}.75`, n: i === 3 ? "=1+1" : null }));
  await w.writeRows(rows.slice(0, 20)); await w.writeRows(rows.slice(20)); await w.close();
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(f);
  assert.deepEqual(wb.worksheets.map((s) => s.name), ["Payments", "Payments (2)", "Payments (3)", "Payments (4)"]);
  let total = 0; const ids = [];
  for (const ws of wb.worksheets) {
    assert.deepEqual(ws.getRow(1).values.slice(1), ["ID", "Date", "Amount", "Note"], "header repeated on every sheet");
    assert.ok(ws.rowCount <= 11);
    ws.eachRow((r, i) => { if (i > 1) { total++; ids.push(r.getCell(1).value); } });
  }
  assert.equal(total, 35); assert.deepEqual(ids, rows.map((r) => r.id));
  const first = wb.worksheets[0].getRow(2);
  assert.ok(first.getCell(2).value instanceof Date, "real Excel date");
  assert.equal(typeof first.getCell(3).value, "number", "real Excel number");
  assert.equal(first.getCell(3).value, 0.75);
  assert.equal(wb.worksheets[0].getRow(5).getCell(4).value, "=1+1", "stored as text, not evaluated as a formula");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- filters / SQL -------------------------------------------------------------------------------------------------------
test("payment filters: accepted forms, canonical output, rejections", () => {
  const ok = validatePaymentFilters({ user_id: UUID.toUpperCase(), plot_id: UUID2, start_date: "2026-01-01", end_date: "2026-01-31", search: "  rent  " });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.filters, { user_id: UUID, plot_id: UUID2, start_date: "2026-01-01", end_date: "2026-01-31", search: "rent" });
  assert.deepEqual(validatePaymentFilters(undefined), { filters: {}, errors: [] });
  assert.deepEqual(validatePaymentFilters({ search: "", user_id: "" }).filters, {}, "empty values are dropped");
  assert.equal(validatePaymentFilters({ search: "x".repeat(500) }).filters.search.length, 100);
  for (const bad of [{ user_id: "nope" }, { plot_id: 5 }, { start_date: "yesterday" }, { end_date: "2026-13-45" }, { start_date: "2026-02-01", end_date: "2026-01-01" },
    { tenant_schema: "other" }, { tenant_id: "x" }, { requested_by: UUID }, { limit: 5 }, "str", [1], { search: {} }]) {
    assert.ok(validatePaymentFilters(bad).errors.length > 0, `rejected: ${JSON.stringify(bad)}`);
  }
});
test("payments module: only existing columns/filters, SQL is parameterised and schema-qualified", () => {
  assert.deepEqual(paymentsModule.columns.map((c) => c.header), ["Payment ID", "Date", "Partner ID", "Partner", "Plot No", "Description", "Amount", "Created At"]);
  const { filters } = validatePaymentFilters({ user_id: UUID, start_date: "2026-01-01", end_date: "2026-01-31", search: "50%_x" });
  const c = paymentsModule.countSql("tenant_a", filters);
  assert.match(c.text, /FROM "tenant_a"\.payments WHERE/);
  assert.equal(c.values.length, 4);
  assert.ok(!c.text.includes(UUID) && !c.text.includes("50%"), "values are bound, never inlined");
  assert.equal(c.values[2], "2026-02-01T00:00:00.000Z", "a bare end date includes the whole day (same as the Payments API)");
  assert.equal(c.values[3], "%50\\%\\_x%", "LIKE wildcards in the search text are escaped (same as the Payments API)");
  const first = paymentsModule.batchSql("tenant_a", filters, null, 5000);
  assert.match(first.text, /LIMIT \$5\)/); assert.equal(first.values.at(-1), 5000);
  assert.ok(!/OFFSET/i.test(first.text), "no OFFSET anywhere");
  const next = paymentsModule.batchSql("tenant_a", filters, { v: "2026-01-02 10:00:00.123456+00", i: UUID2 }, 5000);
  assert.match(next.text, /\("date", "id"\) < \(\$5::timestamp with time zone, \$6::uuid\)/, "composite (date, id) cursor");
  assert.equal(next.values[4], "2026-01-02 10:00:00.123456+00", "exact microsecond text of the last row");
  const nullCur = paymentsModule.batchSql("tenant_a", {}, { v: null, i: UUID2 }, 10);
  assert.match(nullCur.text, /"date" IS NULL AND "id" < \$1::uuid/, "NULL dates (they sort first in DESC) are paged correctly");
  assert.throws(() => paymentsModule.countSql('x"; drop table y; --', {}), /invalid tenant schema/);
  assert.throws(() => jobTable("Bad-Schema"), /invalid tenant schema/);
  assert.equal(getExportModule("payments"), paymentsModule);
  assert.equal(getExportModule("../etc/passwd"), undefined);
  assert.equal(getExportModule({ toString() { return "payments"; } }), undefined);
});
test("canExport: partners are refused, staff allowed", () => {
  assert.equal(paymentsModule.canExport({ role: "partner", is_employee: false }), false);
  assert.equal(paymentsModule.canExport({ role: "super_admin", is_employee: false }), true);
  assert.equal(paymentsModule.canExport({ role: "Sales Manager", is_employee: true }), true);
  assert.equal(paymentsModule.canExport(null), false);
});

test("requestHash: stable for the same request, different otherwise", () => {
  const a = requestHash("payments", "xlsx", { user_id: UUID, search: "a" });
  assert.equal(a, requestHash("payments", "xlsx", { search: "a", user_id: UUID }), "key order does not matter");
  assert.notEqual(a, requestHash("payments", "csv", { user_id: UUID, search: "a" }));
  assert.notEqual(a, requestHash("payments", "xlsx", { user_id: UUID }));
});
test("toPublicJob never exposes the private file reference", () => {
  const pub = toPublicJob({ id: UUID, module: "payments", format: "csv", status: "completed", progress: 100, processed_records: "5", total_records: "5", file_size: "99",
    file_reference: "abcd/secret.csv", filters: {}, requested_by: UUID2, error_message: null, expires_at: new Date(Date.now() + 1000).toISOString() });
  assert.ok(!JSON.stringify(pub).includes("secret") && !("file_reference" in pub));
  assert.equal(pub.job_id, UUID); assert.equal(pub.processed_records, 5); assert.equal(pub.download_ready, true);
  assert.equal(toPublicJob({ id: UUID, status: "completed", expires_at: new Date(Date.now() - 1000).toISOString() }).download_ready, false);
});

// ---- storage -------------------------------------------------------------------------------------------------------------
test("storage: private references, traversal-proof resolve, tenant folder binding, atomic finalize, stale temp", async () => {
  const dir = tmp();
  const st = createExportStorage({ dir, fileSecret: "s3cret", minFreeBytes: 0 });
  const part = await st.partPath("tenant_a", UUID);
  assert.ok(part.endsWith(`${UUID}.part`) && part.startsWith(dir));
  fs.writeFileSync(part, "hello");
  const { reference, size } = await st.finalize("tenant_a", part, "csv");
  assert.equal(size, 5); assert.match(reference, /^[a-f0-9]{16}\/[a-f0-9]{48}\.csv$/);
  assert.ok(!reference.includes("tenant_a"), "the folder name does not reveal the tenant");
  assert.ok(!fs.existsSync(part), "the .part file is gone after the rename");
  assert.equal(fs.readFileSync(st.resolve(reference), "utf8"), "hello");
  assert.ok(st.belongsTo("tenant_a", reference)); assert.ok(!st.belongsTo("tenant_b", reference));
  for (const evil of ["../../etc/passwd", "..\\..\\x", "/abs/path.csv", `${reference}/../x`, "aaaa/bbbb.csv", `${reference}x`, null, 5, ""]) assert.equal(st.resolve(evil), null, `refused: ${evil}`);
  await assert.rejects(st.partPath("tenant_a", "../../x"), /invalid job id/);
  assert.equal(await st.remove(reference), true); assert.equal(await st.remove(reference), false);
  // stale .part
  const p2 = await st.partPath("tenant_a", UUID2); fs.writeFileSync(p2, "x"); fs.utimesSync(p2, new Date(Date.now() - 7 * 3600e3), new Date(Date.now() - 7 * 3600e3));
  assert.equal((await st.staleTemp(6 * 3600e3, false)).length, 1); assert.ok(fs.existsSync(p2), "dry run deletes nothing");
  assert.equal((await st.staleTemp(6 * 3600e3, true)).length, 1); assert.ok(!fs.existsSync(p2));
  const tight = createExportStorage({ dir, fileSecret: "s", minFreeBytes: Number.MAX_SAFE_INTEGER });
  await assert.rejects(tight.assertFreeSpace(), (e) => e.code === "ENOSPC");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- errors / config / notifications ----------------------------------------------------------------------------------------
test("errors are converted to safe messages (no SQL, paths or connection details)", () => {
  const raw = Object.assign(new Error('relation "tenant_a.payments" does not exist at C:\\secret\\path; password=abc'), { code: "42P01" });
  const safe = toSafeError(raw);
  assert.equal(safe.code, "EXPORT_FAILED"); assert.ok(!/tenant_a|secret|password/.test(safe.message));
  assert.equal(toSafeError(Object.assign(new Error("x"), { code: "08006" })).retryable, true);
  assert.equal(toSafeError(Object.assign(new Error("x"), { code: "ENOSPC" })).retryable, false);
  assert.equal(toSafeError(new ExportError("TIMEOUT", "too long", { retryable: false })).code, "TIMEOUT");
});
test("config: safe defaults — disabled, no auto-delete, 48 h retention, private folder, small worker pool", () => {
  const c = loadExportConfig({});
  assert.equal(c.enabled, false); assert.equal(c.autoDelete, false); assert.equal(c.retentionHours, 48);
  assert.equal(c.batchSize, 5000); assert.equal(c.dbPoolMax, 2); assert.equal(c.xlsxMaxRows, 1048576);
  assert.ok(!c.dir.includes(`${path.sep}uploads`), "never inside the publicly served uploads folder");
  assert.equal(loadExportConfig({ EXPORT_XLSX_MAX_ROWS: "999999999" }).xlsxMaxRows, 1048576, "capped at Excel's limit");
  assert.equal(loadExportConfig({ EXPORT_AUTO_DELETE: "true" }).autoDelete, true);
});
test("notification text carries only job id, report name and format — no record data, no links", () => {
  const n = buildNotification({ id: UUID, format: "xlsx", module: "payments", requested_by: UUID2 }, { label: "Payments" }, "completed");
  assert.equal(n.message, "Your Payments export (XLSX) is ready for download.");
  assert.ok(!/https?:|\/api\//.test(JSON.stringify(n)), "no URL in the notification");
  assert.equal(n.data.job_id, UUID);
  assert.match(buildNotification({ id: UUID, format: "csv", module: "payments" }, { label: "Payments" }, "failed").message, /could not be completed/);
});

// ---- engine with a fake database -------------------------------------------------------------------------------------------------
// The fake serves `total` payment rows in (date DESC, id DESC) order through the module's real SQL shape.
const makeFakePool = ({ total, failAtBatch = null, failCode = "08006", job, authOk = true }) => {
  const all = Array.from({ length: total }, (_, i) => ({ id: `id-${String(i).padStart(6, "0")}`, user_id: UUID, partner_name: "P", plot_number: "A-1", description: `d${i}`, amount: `${i}.00`, date: new Date(Date.UTC(2026, 0, 1) - i * 1000), created_at: new Date(Date.UTC(2026, 0, 1)), __cursor_t: `c${i}` }));
  const state = { job: { ...job }, batches: 0, updates: [], released: 0, destroyed: 0, searchPath: [], notifications: [] };
  const query = async (text, values = []) => {
    if (/^SET search_path|^RESET|^SET statement_timeout/i.test(text)) { state.searchPath.push(text); return { rows: [] }; }
    if (/SELECT 1 FROM public\.admin_users WHERE tenant_schema/.test(text)) return { rows: authOk ? [{}] : [] };
    if (/FROM public\.admin_users WHERE id/.test(text)) return { rows: authOk ? [{ role: "super_admin" }] : [] };
    if (/employee_accounts/.test(text)) return { rows: authOk ? [{ is_active: true }] : [] };
    if (/^SELECT \* FROM .*export_jobs/.test(text)) return { rows: [state.job] };
    if (/SET status = 'processing'/.test(text)) { state.job.status = "processing"; state.job.attempts = (state.job.attempts || 0) + 1; return { rows: [state.job] }; }
    if (/SET total_records/.test(text)) return { rows: [], rowCount: 1 };
    if (/SET processed_records = \$2, progress/.test(text)) { state.updates.push({ processed: values[1], progress: values[2] }); return { rows: [], rowCount: state.job.status === "processing" ? 1 : 0 }; }
    if (/SET status = 'completed'/.test(text)) { state.job.status = "completed"; state.job.file_reference = values[2]; state.job.file_size = values[3]; state.job.progress = 100; return { rows: [], rowCount: 1 }; }
    if (/SET status = 'failed'/.test(text)) { state.job.status = "failed"; state.job.error_message = values[1]; return { rows: [], rowCount: 1 }; }
    if (/SET status = 'queued'/.test(text)) { state.job.status = "queued"; state.job.error_message = values[1]; return { rows: [], rowCount: 1 }; }
    if (/INSERT INTO .*admin_notifications/.test(text)) { state.notifications.push(values); return { rows: [] }; }
    if (/count\(\*\)::bigint/.test(text)) return { rows: [{ n: String(total) }] };
    if (/WITH b AS/.test(text)) {
      state.batches++;
      if (failAtBatch && state.batches === failAtBatch) throw Object.assign(new Error("connection terminated unexpectedly: host=db.internal password=hunter2"), { code: failCode });
      const limit = values.at(-1);
      const lastId = values.find((v) => typeof v === "string" && v.startsWith("id-"));
      const start = lastId ? all.findIndex((r) => r.id === lastId) + 1 : 0;
      return { rows: all.slice(start, start + limit) };
    }
    throw new Error("unexpected query: " + text.slice(0, 80));
  };
  const client = { query, on() {}, removeListener() {}, release: () => { state.released++; } };
  client.release = (destroy) => { state.released++; if (destroy) state.destroyed++; };
  return { state, pool: { query, connect: async () => client }, all };
};

const baseJob = (over = {}) => ({ id: UUID, requested_by: UUID2, requested_by_type: "admin", module: "payments", format: "csv", filters: {}, status: "queued", attempts: 0, ...over });
const engine = (fake, over = {}) => {
  const dir = tmp();
  const cfg = { ...loadExportConfig({}), dir, fileSecret: "t", minFreeBytes: 0, batchSize: 1000, progressIntervalMs: 0, ...over.cfg };
  const storage = over.storage || createExportStorage(cfg);
  const notifier = { notify: async (schema, job, mod, outcome) => { fake.state.notifications.push([outcome, job.id]); } };
  const svc = createExportService({ pool: fake.pool, cfg, storage, notifier, log: { error() {}, info() {} }, ...(over.svc || {}) });
  return { svc, dir, cfg, storage };
};

test("engine: batches of cfg.batchSize, every row exactly once, tenant schema set on the connection, file finalized, 100% only at the end", async () => {
  const fake = makeFakePool({ total: 2500, job: baseJob() });
  const { svc, dir } = engine(fake);
  const r = await svc.runExportJob({ jobId: UUID, schema: "tenant_a" });
  assert.equal(r.status, "completed"); assert.equal(r.processed, 2500); assert.equal(fake.state.batches, 3, "1000 + 1000 + 500");
  assert.deepEqual(fake.state.searchPath.slice(0, 2), ['SET search_path TO "tenant_a", public', "SET statement_timeout = 120000"]);
  assert.ok(fake.state.searchPath.includes("RESET search_path"), "connection reset before it goes back to the pool");
  assert.equal(fake.state.released, 1);
  assert.ok(fake.state.updates.every((u) => u.progress <= 100)); assert.equal(fake.state.job.progress, 100);
  const file = path.join(dir, fake.state.job.file_reference);
  const lines = fs.readFileSync(file, "utf8").trim().split("\r\n");
  assert.equal(lines.length, 2501); assert.ok(lines[1].includes("id-000000") && lines[2500].includes("id-002499"));
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".part")), [], "no .part left behind");
  assert.deepEqual(fake.state.notifications.at(-1), ["completed", UUID]);
  fs.rmSync(dir, { recursive: true, force: true });
});
test("engine: xlsx output has the same rows", async () => {
  const fake = makeFakePool({ total: 1200, job: baseJob({ format: "xlsx" }) });
  const { svc, dir } = engine(fake, { cfg: { batchSize: 500, xlsxMaxRows: 701 } });
  const r = await svc.runExportJob({ jobId: UUID, schema: "tenant_a" });
  assert.equal(r.processed, 1200);
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(path.join(dir, fake.state.job.file_reference));
  assert.equal(wb.worksheets.length, 2, "700 rows + 500 rows -> two worksheets at a 701-row limit");
  assert.equal(wb.worksheets.reduce((n, s) => n + s.rowCount - 1, 0), 1200);
  fs.rmSync(dir, { recursive: true, force: true });
});
test("engine: database failure mid-run -> safe message, retryable on attempt 1, partial file removed, connection released", async () => {
  const fake = makeFakePool({ total: 3000, failAtBatch: 2, job: baseJob() });
  const { svc, dir } = engine(fake);
  await assert.rejects(svc.runExportJob({ jobId: UUID, schema: "tenant_a", attempt: 0, maxAttempts: 2 }), (e) => e.retryable === true && !e.final);
  assert.equal(fake.state.job.status, "queued", "goes back to the queue for the next attempt");
  assert.ok(!/password|hunter2|db\.internal/.test(String(fake.state.job.error_message)), "no connection details stored");
  assert.equal(fake.state.released, 1);
  const leftovers = fs.existsSync(dir) ? fs.readdirSync(dir).flatMap((d) => fs.readdirSync(path.join(dir, d))) : [];
  assert.deepEqual(leftovers, [], "the half-written file was deleted");
  fs.rmSync(dir, { recursive: true, force: true });
});
test("engine: last attempt fails -> status failed + failure notification, error is generic", async () => {
  const fake = makeFakePool({ total: 3000, failAtBatch: 1, job: baseJob() });
  const { svc, dir } = engine(fake);
  await assert.rejects(svc.runExportJob({ jobId: UUID, schema: "tenant_a", attempt: 1, maxAttempts: 2 }), (e) => e.final === true);
  assert.equal(fake.state.job.status, "failed");
  assert.equal(fake.state.job.error_message, "The database was temporarily unavailable.");
  assert.deepEqual(fake.state.notifications.at(-1), ["failed", UUID]);
  fs.rmSync(dir, { recursive: true, force: true });
});
test("engine: a retry after a failure succeeds and produces a complete file (restart-safe)", async () => {
  const fake = makeFakePool({ total: 2200, failAtBatch: 2, job: baseJob() });
  const { svc, dir } = engine(fake);
  await assert.rejects(svc.runExportJob({ jobId: UUID, schema: "tenant_a", attempt: 0, maxAttempts: 2 }));
  fake.state.batches = 99; // the "database" is healthy again
  const r = await svc.runExportJob({ jobId: UUID, schema: "tenant_a", attempt: 1, maxAttempts: 2 });
  assert.equal(r.status, "completed"); assert.equal(r.processed, 2200);
  assert.equal(fs.readFileSync(path.join(dir, fake.state.job.file_reference), "utf8").trim().split("\r\n").length, 2201);
  fs.rmSync(dir, { recursive: true, force: true });
});
test("engine: unauthorised requester / unknown module / bad filters / bad format fail WITHOUT reading data and without retry", async () => {
  for (const [label, fake, over] of [
    ["requester gone", makeFakePool({ total: 10, authOk: false, job: baseJob() })],
    ["unknown module", makeFakePool({ total: 10, job: baseJob({ module: "farmers" }) })],
    ["tampered filters", makeFakePool({ total: 10, job: baseJob({ filters: { tenant_schema: "other" } }) })],
    ["bad format", makeFakePool({ total: 10, job: baseJob({ format: "exe" }) })],
  ]) {
    const { svc, dir } = engine(fake);
    await assert.rejects(svc.runExportJob({ jobId: UUID, schema: "tenant_a", attempt: 0, maxAttempts: 3 }), (e) => e.final === true, label);
    assert.equal(fake.state.batches, 0, `${label}: no data query ran`);
    assert.equal(fake.state.job.status, "failed", label);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test("engine: job ids from another tenant / finished jobs are not re-run", async () => {
  const fake = makeFakePool({ total: 10, job: baseJob({ status: "completed" }) });
  const { svc, dir } = engine(fake);
  assert.deepEqual(await svc.runExportJob({ jobId: UUID, schema: "tenant_a" }), { skipped: true, status: "completed" });
  assert.equal(fake.state.batches, 0);
  await assert.rejects(svc.runExportJob({ jobId: UUID, schema: 'x"; drop table y;--' }), /Invalid export job/);
  fs.rmSync(dir, { recursive: true, force: true });
});
test("engine: storage failure (disk full / finalize error) -> failed, no partial file", async () => {
  const fake = makeFakePool({ total: 1500, job: baseJob() });
  const dir0 = tmp(); const real = createExportStorage({ dir: dir0, fileSecret: "t", minFreeBytes: 0 });
  const storage = { ...real, finalize: async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write '/var/x'"), { code: "ENOSPC" }); }, partPath: real.partPath, removeFile: real.removeFile, assertFreeSpace: real.assertFreeSpace, remove: real.remove };
  const { svc } = engine(fake, { storage });
  await assert.rejects(svc.runExportJob({ jobId: UUID, schema: "tenant_a", attempt: 0, maxAttempts: 3 }), (e) => e.final === true && e.code === "INSUFFICIENT_STORAGE");
  assert.equal(fake.state.job.status, "failed"); assert.ok(!/\/var\/x/.test(fake.state.job.error_message));
  const left = fs.readdirSync(dir0).flatMap((d) => fs.readdirSync(path.join(dir0, d)));
  assert.deepEqual(left, []);
  // not enough free space up front
  const fake2 = makeFakePool({ total: 10, job: baseJob() });
  const { svc: svc2 } = engine(fake2, { cfg: { minFreeBytes: Number.MAX_SAFE_INTEGER } });
  await assert.rejects(svc2.runExportJob({ jobId: UUID, schema: "tenant_a" }), (e) => e.code === "INSUFFICIENT_STORAGE");
  assert.equal(fake2.state.batches, 0);
  fs.rmSync(dir0, { recursive: true, force: true });
});
test("engine: timeout stops the job (no retry) and removes the partial file", async () => {
  const fake = makeFakePool({ total: 5000, job: baseJob() });
  let t = 0;
  const { svc, dir } = engine(fake, { svc: { now: () => (t += 400) }, cfg: { jobTimeoutMs: 1000, batchSize: 500 } });
  await assert.rejects(svc.runExportJob({ jobId: UUID, schema: "tenant_a", attempt: 0, maxAttempts: 3 }), (e) => e.code === "TIMEOUT" && e.final === true);
  assert.equal(fake.state.job.status, "failed");
  fs.rmSync(dir, { recursive: true, force: true });
});
test("engine: cancelled while running stops quietly and leaves no file", async () => {
  const fake = makeFakePool({ total: 5000, job: baseJob() });
  const orig = fake.pool.query;
  let n = 0;
  fake.pool.query = async (text, values) => { if (/SET processed_records = \$2, progress/.test(text) && ++n === 2) fake.state.job.status = "cancelled"; return orig(text, values); };
  const { svc, dir } = engine(fake, { cfg: { batchSize: 500 } });
  const r = await svc.runExportJob({ jobId: UUID, schema: "tenant_a" });
  assert.equal(r.status, "cancelled"); assert.equal(fake.state.job.status, "cancelled");
  const left = fs.existsSync(dir) ? fs.readdirSync(dir).flatMap((d) => fs.readdirSync(path.join(dir, d))) : [];
  assert.deepEqual(left, []);
  fs.rmSync(dir, { recursive: true, force: true });
});
