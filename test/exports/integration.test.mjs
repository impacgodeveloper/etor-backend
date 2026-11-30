// End-to-end tests of the background export workflow: REAL API process + REAL BullMQ/Redis + REAL separate worker
// process + the TEST database. It starts its own API (port 5090) and workers on an isolated queue and an isolated
// temp export folder, creates two temporary tenants through the real registration flow, seeds synthetic payments,
// and removes everything afterwards. Refuses to run unless the database is farmyieldiq_test.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { startSmtpSink, unqp } from "./smtpSink.mjs";

const ROOT = new URL("../../", import.meta.url);
const ROOT_DIR = fileURLToPath(ROOT);
const require = createRequire(new URL("package.json", ROOT));
const pg = require("pg");
const jwt = require("jsonwebtoken");
const ExcelJS = require("exceljs");
const { Queue } = require("bullmq");
const env = require("dotenv").parse(fs.readFileSync(new URL(".env", ROOT)));

const API_PORT = 5090, API = `http://localhost:${API_PORT}`;
const QUEUE = "exports_test_" + crypto.randomBytes(4).toString("hex");
const EXPORT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fyiq-exp-int-"));
const PASS = "ExpTest#12345";
const BIG = Number(process.env.EXPORT_TEST_BIG || 120000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const baseEnv = {
  ...process.env, ...env, EXPORTS_ENABLED: "true", EXPORT_QUEUE_NAME: QUEUE, EXPORT_DIR, EXPORT_BATCH_SIZE: "1000",
  EXPORT_RETRY_BACKOFF_MS: "500", EXPORT_LOCK_DURATION_MS: "3000", EXPORT_STALLED_INTERVAL_MS: "1000", EXPORT_PROGRESS_INTERVAL_MS: "100",
  EXPORT_MAX_ACTIVE_PER_USER: "3", EXPORT_MAX_ACTIVE_PER_TENANT: "10", EXPORT_MAX_PER_USER_PER_HOUR: "500", EXPORT_MAX_ATTEMPTS: "2",
  EXPORT_EMAIL_ENABLED: "false", PORT: String(API_PORT),
};

let db, A, B, adminA, adminB, tokenA, tokenB, empTok, emp2Tok, partnerTok, ids = {};
const children = [];

const spawnNode = (args, extraEnv = {}, label = "proc") => {
  const child = spawn(process.execPath, args, { cwd: ROOT_DIR, env: { ...baseEnv, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
  child.out = "";
  child.stdout.on("data", (d) => { child.out += d; });
  child.stderr.on("data", (d) => { child.out += d; });
  children.push(child);
  child.label = label;
  return child;
};
const waitFor = async (fn, ms = 30000, step = 100) => {
  const t = Date.now();
  for (;;) {
    const v = await fn(); if (v) return v;
    if (Date.now() - t > ms) {
      const w = children.filter((c) => c.label === "worker").map((c) => `[worker exit=${c.exitCode}] ` + c.out.slice(-1200)).join(" | ");
      throw new Error("timeout waiting for condition: " + w);
    }
    await sleep(step);
  }
};
const startApi = async (port = API_PORT, extra = {}) => {
  const c = spawnNode(["server.js"], { PORT: String(port), ...extra }, "api");
  await waitFor(async () => { try { return (await fetch(`http://localhost:${port}/api/health`)).ok; } catch { return false; } }, 40000);
  return c;
};
const startWorker = async (extra = {}) => {
  const c = spawnNode(["src/workers/exportWorker.js"], extra, "worker");
  await waitFor(() => /worker started/.test(c.out), 20000);
  return c;
};
const stop = async (c) => { if (c && c.exitCode === null) { c.kill("SIGKILL"); await new Promise((r) => c.once("exit", r)); } };

const call = async (token, p, opts = {}, base = API) => {
  const r = await fetch(base + p, { method: opts.method || "GET", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let json = null; let buf = null;
  const ct = r.headers.get("content-type") || "";
  if (ct.includes("json")) json = await r.json().catch(() => null); else buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, json, buf, headers: r.headers };
};
const create = (token, body) => call(token, "/api/exports", { method: "POST", body });
const status = async (token, id) => (await call(token, `/api/exports/${id}`)).json?.data;
const waitDone = (token, id, ms = 60000) => waitFor(async () => { const s = await status(token, id); return s && ["completed", "failed", "cancelled", "expired"].includes(s.status) ? s : null; }, ms, 200);
const jobRow = async (schema, id) => (await db.query(`select * from "${schema}".export_jobs where id=$1`, [id])).rows[0];

// ---- parse downloaded files -------------------------------------------------------------------------------------
const parseCsv = (buf) => {
  const text = buf.toString("utf8").replace(/^﻿/, ""); const rows = []; let f = "", r = [], q = false;
  for (let i = 0; i < text.length; i++) { const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { r.push(f); f = ""; } else if (ch === "\r") { /* */ } else if (ch === "\n") { r.push(f); rows.push(r); r = []; f = ""; } else f += ch; }
  return rows;
};
const parseXlsx = async (buf) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); const rows = []; for (const ws of wb.worksheets) ws.eachRow((r, i) => { if (i > 1) rows.push(r.values.slice(1)); }); return { rows, sheets: wb.worksheets.length, header: wb.worksheets[0].getRow(1).values.slice(1) }; };
const dbRows = async (schema, where = "true", params = []) => (await db.query(`select id, "date", amount::text amt, description from "${schema}".payments where ${where} order by "date" desc, id desc`, params)).rows;
const download = (token, id) => call(token, `/api/exports/${id}/download`);
const aDir = async () => path.join(EXPORT_DIR, (await jobRow(A, ids.j1)).file_reference.split("/")[0]);

before(async () => {
  db = new pg.Client({ connectionString: env.DATABASE_URL, ssl: false });
  await db.connect();
  const name = (await db.query("select current_database() d")).rows[0].d;
  if (name !== "farmyieldiq_test") throw new Error("refusing to run against " + name);
  await startApi();
  const reg = async (tag) => {
    const r = await call(null, "/api/auth/register", { method: "POST", body: { name: `Exp ${tag}`, email: `exp-${tag.toLowerCase()}@example.invalid`, password: PASS, organization_name: `Exp Test ${tag}` } });
    assert.ok(r.json?.data?.token, "register " + tag + " -> " + r.status + " " + JSON.stringify(r.json));
    return { token: r.json.data.token, schema: r.json.data.user.tenant_schema, id: r.json.data.user.id };
  };
  const a = await reg("A"), b = await reg("B");
  tokenA = a.token; tokenB = b.token; A = a.schema; B = b.schema; adminA = a.id; adminB = b.id;
  const SA = `"${A}"`, SB = `"${B}"`;
  const partners = (await db.query(`insert into ${SA}.partners (name,email,phone,portfolio_value) values ('Partner One','p1@example.invalid','9000000001',1),('Partner "Two", Esq.','p2@example.invalid','9000000002',2),('=cmd|x','p3@example.invalid','9000000003',3) returning id,name`)).rows;
  ids.p1 = partners[0].id; ids.p2 = partners[1].id; ids.p3 = partners[2].id;
  await db.query(`insert into ${SA}.layouts (name,address,village_name) values ('L','a','v')`);
  const plot = (await db.query(`insert into ${SA}.plots (layout_id,block_id,plot_number,survey_number,length,width,area,facing,status,price_per_sqft,total_price,layout_name,block_name) values ((select id from ${SA}.layouts limit 1),gen_random_uuid(),'EXP-PLOT-7','S',1,1,1,'East','Available',1,1,'L','B') returning id`)).rows[0];
  ids.plot = plot.id;
  // 3,000 payments: many identical timestamps (tie-break test), some NULL dates, awkward descriptions, negative amounts, 3 partners
  await db.query(`insert into ${SA}.payments (user_id, plot_id, amount, "date", description)
    select (array[$1,$2,$3])[1+(g%3)]::uuid, case when g%10=0 then $4::uuid else null end,
           case when g%4=0 then -(g*100+0.25) else g*100+0.5 end,
           case when g%97=0 then null else timestamptz '2026-03-01 10:00:00+00' - ((g/50) || ' hours')::interval end,
           case when g%7=0 then 'Rent, "March"'||E'\\nline2' when g%11=0 then '=SUM(A1)' when g%13=0 then 'ünï 😀 100% done_' else 'Payment '||g end
      from generate_series(1,3000) g`, [ids.p1, ids.p2, ids.p3, ids.plot]);
  await db.query(`insert into ${SB}.payments (user_id, amount, "date", description) select gen_random_uuid(), g, now(), 'B-PAYMENT '||g from generate_series(1,50) g`);
  // employees (A): one active, one that will be deactivated
  const emps = (await db.query(`insert into ${SA}.employee_accounts (email,password,name,role_title,is_active) values ('emp1@exp.invalid','x','Emp One','Agent',true),('emp2@exp.invalid','x','Emp Two','Agent',true) returning id`)).rows;
  ids.emp = emps[0].id; ids.emp2 = emps[1].id;
  const sign = (p) => jwt.sign({ tenant_schema: A, ...p }, env.JWT_SECRET, { expiresIn: "2h" });
  empTok = sign({ id: ids.emp, role: "Agent", is_employee: true, email: "emp1@exp.invalid" });
  emp2Tok = sign({ id: ids.emp2, role: "Agent", is_employee: true, email: "emp2@exp.invalid" });
  partnerTok = sign({ id: ids.p1, role: "partner", is_employee: false, email: "p1@example.invalid" });
});

after(async () => {
  for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
  await sleep(500);
  try { const q = new Queue(QUEUE, { connection: { host: env.REDIS_HOST || "127.0.0.1", port: Number(env.REDIS_PORT || 6379) } }); await q.obliterate({ force: true }); await q.close(); } catch { /* best effort */ }
  if (db) {
    for (const [id, schema] of [[adminA, A], [adminB, B]]) {
      if (!id) continue;
      try {
        const fks = (await db.query(`select c.conrelid::regclass::text t, a.attname col from pg_constraint c join pg_attribute a on a.attrelid=c.conrelid and a.attnum=c.conkey[1] where c.contype='f' and c.confrelid='public.admin_users'::regclass and c.confdeltype <> 'c'`)).rows;
        for (const f of fks) await db.query(`delete from ${f.t} where ${f.col} = $1`, [id]);
        await db.query("delete from public.partner_registry where schema_name = $1", [schema]).catch(() => {});
        await db.query("delete from public.admin_users where id = $1", [id]);
        await db.query(`drop schema if exists "${schema}" cascade`);
      } catch (e) { console.error("cleanup error:", e.message); }
    }
    await db.end();
  }
  fs.rmSync(EXPORT_DIR, { recursive: true, force: true });
});

// ======================================================================================================================
test("authentication / authorisation / validation of POST /api/exports", async () => {
  assert.equal((await create(null, { module: "payments", format: "csv" })).status, 401, "no token");
  assert.equal((await create("garbage", { module: "payments", format: "csv" })).status, 401, "bad token");
  const expired = jwt.sign({ id: adminA, role: "super_admin", is_employee: false, tenant_schema: A }, env.JWT_SECRET, { expiresIn: -10 });
  assert.equal((await create(expired, { module: "payments", format: "csv" })).status, 401, "expired session");
  assert.equal((await create(partnerTok, { module: "payments", format: "csv" })).status, 403, "partner token");
  for (const [body, code] of [
    [{ module: "farmers", format: "csv" }, "INVALID_MODULE"], [{ format: "csv" }, "INVALID_MODULE"], [{ module: "payments", format: "pdf" }, "INVALID_FORMAT"],
    [{ module: "payments", format: "csv", filters: { user_id: "x" } }, "INVALID_FILTERS"], [{ module: "payments", format: "csv", filters: { tenant_schema: B } }, "INVALID_FILTERS"],
    [{ module: "payments", format: "csv", filters: { start_date: "2026-02-01", end_date: "2026-01-01" } }, "INVALID_FILTERS"], [{ module: "payments", format: "csv", filters: [1] }, "INVALID_FILTERS"],
  ]) {
    const r = await create(tokenA, body);
    assert.equal(r.status, 400, JSON.stringify(body)); assert.equal(r.json.code, code);
  }
  assert.equal((await db.query(`select count(*)::int n from "${A}".export_jobs`)).rows[0].n, 0, "rejected requests created nothing");
});

test("with NO worker running: request is accepted fast, job waits in the queue, duplicates / limits / cancel behave", async () => {
  const t0 = Date.now();
  const r = await create(tokenA, { module: "payments", format: "xlsx" });
  const ms = Date.now() - t0;
  assert.equal(r.status, 202); assert.equal(r.json.message, "Export request accepted"); assert.equal(r.json.data.status, "queued"); assert.equal(r.json.data.format, "xlsx");
  assert.ok(ms < 1500, `accepted in ${ms} ms`);
  ids.j1 = r.json.data.job_id;
  const s = await status(tokenA, ids.j1);
  assert.equal(s.status, "queued"); assert.equal(s.progress, 0); assert.equal(s.download_ready, false);
  assert.equal((await download(tokenA, ids.j1)).status, 409, "not ready -> 409");
  // sequential duplicate
  const d = await create(tokenA, { module: "payments", format: "xlsx" });
  assert.equal(d.status, 200); assert.equal(d.json.duplicate, true); assert.equal(d.json.data.job_id, ids.j1);
  // simultaneous identical clicks: exactly one job
  const before = (await db.query(`select count(*)::int n from "${A}".export_jobs`)).rows[0].n;
  const burst = await Promise.all(Array.from({ length: 6 }, () => create(tokenA, { module: "payments", format: "csv", filters: { search: "burst" } })));
  const created = burst.filter((x) => x.status === 202), dups = burst.filter((x) => x.status === 200);
  assert.equal(created.length, 1, "one job created"); assert.equal(dups.length, 5); assert.ok(dups.every((x) => x.json.data.job_id === created[0].json.data.job_id));
  assert.equal((await db.query(`select count(*)::int n from "${A}".export_jobs`)).rows[0].n, before + 1);
  ids.j2 = created[0].json.data.job_id;
  // per-user active limit = 3
  const j3 = await create(tokenA, { module: "payments", format: "csv", filters: { search: "third" } }); assert.equal(j3.status, 202);
  const j4 = await create(tokenA, { module: "payments", format: "csv", filters: { search: "fourth" } });
  assert.equal(j4.status, 429); assert.equal(j4.json.code, "EXPORT_LIMIT");
  // cancel a queued job -> slot frees up, no worker will ever pick it
  const c = await call(tokenA, `/api/exports/${j3.json.data.job_id}/cancel`, { method: "POST" });
  assert.equal(c.status, 200); assert.equal((await status(tokenA, j3.json.data.job_id)).status, "cancelled");
  assert.equal((await call(tokenA, `/api/exports/${j3.json.data.job_id}/cancel`, { method: "POST" })).status, 409, "cannot cancel twice");
  const j5 = await create(tokenA, { module: "payments", format: "csv", filters: { search: "fifth" } }); assert.equal(j5.status, 202); ids.j5 = j5.json.data.job_id;
});

test("worker starts later: the queued jobs are processed; xlsx content equals the database exactly", async () => {
  ids.worker = await startWorker();
  const done = await waitDone(tokenA, ids.j1);
  assert.equal(done.status, "completed"); assert.equal(done.progress, 100); assert.equal(done.processed_records, 3000); assert.equal(done.total_records, 3000);
  const dl = await download(tokenA, ids.j1);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(dl.headers.get("content-disposition"), /^attachment; filename="payments_\d{8}_\d{6}\.xlsx"$/);
  assert.equal(dl.headers.get("cache-control"), "private, no-store");
  assert.equal(Number(dl.headers.get("content-length")), dl.buf.length); assert.equal(dl.buf.length, done.file_size);
  const { rows, header, sheets } = await parseXlsx(dl.buf);
  assert.deepEqual(header, ["Payment ID", "Date", "Partner ID", "Partner", "Plot No", "Description", "Amount", "Created At"]);
  const expected = await dbRows(A);
  assert.equal(rows.length, expected.length); assert.equal(sheets, 1);
  assert.deepEqual(rows.map((r) => r[0]), expected.map((r) => r.id), "same rows in the same (date DESC, id DESC) order, ties and NULL dates included");
  const sumX = rows.reduce((s, r) => s + Number(r[6]), 0), sumDb = expected.reduce((s, r) => s + Number(r.amt), 0);
  assert.ok(Math.abs(sumX - sumDb) < 0.01, `amount totals equal (${sumX} vs ${sumDb})`);
  const byId = new Map(expected.map((r) => [r.id, r]));
  for (const r of rows.slice(0, 400)) { const e = byId.get(r[0]); assert.equal(r[5] ?? "", e.description ?? ""); assert.equal(r[1] == null ? null : new Date(r[1]).getTime(), e.date === null ? null : e.date.getTime()); }
  const withPartner = rows.filter((r) => r[3]).length; assert.equal(withPartner, 3000, "partner name resolved for every payment");
  assert.ok(rows.some((r) => r[4] === "EXP-PLOT-7"), "plot number resolved"); assert.equal(rows.filter((r) => r[4]).length, 300);
  assert.equal(rows.filter((r) => r[1] == null).length, expected.filter((r) => r.date === null).length);
});

test("csv content: quoting, newlines, formula guard, unicode, exact money; filters apply exactly like the Payments API", async () => {
  const done = await waitDone(tokenA, ids.j2);   // search "burst" -> no description matches
  assert.equal(done.status, "completed"); assert.equal(done.processed_records, 0);
  const emptyCsv = parseCsv((await download(tokenA, ids.j2)).buf); assert.equal(emptyCsv.length, 1, "header only");
  // full csv
  const r = await create(tokenA, { module: "payments", format: "csv" }); ids.csvAll = r.json.data.job_id;
  const d = await waitDone(tokenA, ids.csvAll); assert.equal(d.status, "completed");
  const dl = await download(tokenA, ids.csvAll);
  assert.equal(dl.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.ok(dl.buf.slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), "UTF-8 BOM");
  const rows = parseCsv(dl.buf); const expected = await dbRows(A);
  assert.equal(rows.length, expected.length + 1);
  assert.deepEqual(rows.slice(1).map((x) => x[0]), expected.map((x) => x.id));
  const byId = new Map(expected.map((x) => [x.id, x]));
  const multi = rows.find((x) => x[5].includes("\nline2")); assert.ok(multi && multi[5].startsWith('Rent, "March"'), "comma, quotes and newline survive");
  assert.ok(rows.some((x) => x[5] === "'=SUM(A1)"), "formula text is neutralised");
  assert.ok(rows.some((x) => x[5].includes("ünï 😀 100% done_")), "unicode and LIKE characters survive");
  assert.ok(rows.some((x) => x[3] === "'=cmd|x"), "formula in a partner name is neutralised");
  for (const x of rows.slice(1, 300)) assert.equal(x[6], byId.get(x[0]).amt, "money is the exact decimal string");
  // filters (independent SQL for the expectation)
  const cases = [
    [{ user_id: ids.p2 }, `user_id = '${ids.p2}'`],
    [{ plot_id: ids.plot }, `plot_id = '${ids.plot}'`],
    [{ start_date: "2026-02-27", end_date: "2026-02-28" }, `"date" >= '2026-02-27T00:00:00Z' and "date" < '2026-03-01T00:00:00Z'`],
    [{ search: "100%" }, `description ilike '%100\\%%'`],
    [{ user_id: ids.p1, search: "Rent", start_date: "2026-02-01" }, `user_id='${ids.p1}' and description ilike '%Rent%' and "date" >= '2026-02-01T00:00:00Z'`],
  ];
  for (const [filters, sql] of cases) {
    const j = await create(tokenA, { module: "payments", format: "csv", filters }); assert.equal(j.status, 202, JSON.stringify(filters));
    const s = await waitDone(tokenA, j.json.data.job_id); assert.equal(s.status, "completed", JSON.stringify(filters));
    const got = parseCsv((await download(tokenA, j.json.data.job_id)).buf).slice(1).map((x) => x[0]);
    const want = (await dbRows(A, sql)).map((x) => x.id);
    assert.ok(want.length > 0 || filters.search === "100%", `non-trivial case ${JSON.stringify(filters)}`);
    assert.deepEqual(got, want, `filter ${JSON.stringify(filters)}`);
    assert.equal(s.total_records, want.length);
  }
});

test("tenant isolation + ownership + role rules for status, download, history, cancel", async () => {
  // tenant B cannot see tenant A's job in any way
  for (const p of [`/api/exports/${ids.j1}`, `/api/exports/${ids.j1}/download`]) assert.equal((await call(tokenB, p)).status, 404, p);
  assert.equal((await call(tokenB, `/api/exports/${ids.j1}/cancel`, { method: "POST" })).status, 404);
  const histB = await call(tokenB, "/api/exports"); assert.equal(histB.status, 200); assert.equal(histB.json.data.length, 0, "B's history has none of A's jobs");
  // B exports its own data: only B rows
  const jb = await create(tokenB, { module: "payments", format: "csv" }); assert.equal(jb.status, 202);
  const sb = await waitDone(tokenB, jb.json.data.job_id); assert.equal(sb.status, "completed"); assert.equal(sb.processed_records, 50);
  const bRows = parseCsv((await download(tokenB, jb.json.data.job_id)).buf).slice(1);
  assert.equal(bRows.length, 50); assert.ok(bRows.every((x) => x[5].startsWith("B-PAYMENT")), "only tenant B's records");
  assert.equal((await call(tokenA, `/api/exports/${jb.json.data.job_id}`)).status, 404, "and A cannot see B's job");
  // a spoofed tenant in the body/query/header is ignored: the job belongs to the token's tenant
  const spoof = await call(tokenA, "/api/exports?tenant_schema=" + B, {}); assert.equal(spoof.status, 200);
  const sp = await create(tokenA, { module: "payments", format: "csv", tenant_schema: B, tenant_id: B, filters: { search: "spoof" } });
  assert.equal(sp.status, 202);
  assert.equal((await db.query(`select count(*)::int n from "${B}".export_jobs where id=$1`, [sp.json.data.job_id])).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int n from "${A}".export_jobs where id=$1`, [sp.json.data.job_id])).rows[0].n, 1);
  await waitDone(tokenA, sp.json.data.job_id);
  // employees: see only their own jobs; admins see the tenant's
  assert.equal((await call(empTok, `/api/exports/${ids.j1}`)).status, 404, "employee cannot read the admin's job");
  assert.equal((await download(empTok, ids.j1)).status, 404);
  const je = await create(empTok, { module: "payments", format: "csv", filters: { user_id: ids.p1 } }); assert.equal(je.status, 202);
  const se = await waitDone(empTok, je.json.data.job_id); assert.equal(se.status, "completed");
  assert.equal((await download(empTok, je.json.data.job_id)).status, 200);
  assert.equal((await call(tokenA, `/api/exports/${je.json.data.job_id}`)).status, 200, "tenant admin can see the employee's job");
  assert.equal((await download(tokenA, je.json.data.job_id)).status, 200);
  assert.equal((await call(emp2Tok, `/api/exports/${je.json.data.job_id}`)).status, 404, "another employee cannot");
  const histE = await call(empTok, "/api/exports?limit=100"); assert.ok(histE.json.data.length >= 1 && histE.json.data.every((j) => j.requested_by === ids.emp), "employee history = own jobs only");
  const histA = await call(tokenA, "/api/exports?limit=100"); assert.ok(histA.json.data.some((j) => j.requested_by === ids.emp) && histA.json.data.some((j) => j.requested_by === adminA));
  assert.equal((await call(partnerTok, "/api/exports")).status, 403, "partners have no export access");
  // nothing in any response leaks storage paths / references
  const all = JSON.stringify([histA.json, histE.json, await status(tokenA, ids.j1)]);
  assert.ok(!/file_reference|fyiq-exp|\\\\|\.xlsx"|\.csv"|[a-f0-9]{48}/.test(all.replace(/filename/g, "")), "no file reference or path in API responses");
});

test("history: standard cursor pagination, filters, validation", async () => {
  const want = (await db.query(`select id from "${A}".export_jobs order by created_at desc, id desc`)).rows.map((r) => r.id);
  const got = []; let cursor = "start"; let guard = 0;
  for (;;) {
    const r = await call(tokenA, `/api/exports?cursor=${encodeURIComponent(cursor)}&limit=3`);
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.ok(r.json.data.length <= 3);
    got.push(...r.json.data.map((j) => j.job_id));
    assert.ok("limit" in r.json.pagination && "has_more" in r.json.pagination && "next_cursor" in r.json.pagination, "standard pagination block");
    if (!r.json.pagination.has_more) break;
    cursor = r.json.pagination.next_cursor; if (++guard > 50) throw new Error("runaway");
  }
  assert.deepEqual(got, want, "every job exactly once, newest first");
  const f = await call(tokenA, "/api/exports?status=completed&format=csv&module=payments&limit=100");
  assert.ok(f.json.data.length > 0 && f.json.data.every((j) => j.status === "completed" && j.format === "csv"));
  assert.equal((await call(tokenA, "/api/exports?cursor=tampered.value")).status, 400);
  assert.equal((await call(tokenA, "/api/exports?sort_order=sideways")).status, 400);
  const dated = await call(tokenA, "/api/exports?start_date=2020-01-01&end_date=2099-01-01&limit=100"); assert.equal(dated.status, 200);
  assert.equal((await call(tokenA, "/api/exports/not-a-uuid")).status, 404);
});

test("expired downloads are refused (410) and marked expired; nothing is deleted", async () => {
  await db.query(`update "${A}".export_jobs set expires_at = now() - interval '1 minute' where id = $1`, [ids.csvAll]);
  const r = await download(tokenA, ids.csvAll);
  assert.equal(r.status, 410); assert.equal(r.json.code, "EXPORT_EXPIRED");
  assert.equal((await status(tokenA, ids.csvAll)).status, "expired");
  const row = await jobRow(A, ids.csvAll); assert.ok(row.file_reference, "file reference kept: automatic deletion is off");
  assert.ok(fs.existsSync(path.join(EXPORT_DIR, row.file_reference)), "the file itself is still on disk");
});

test("notifications: completion notice in the existing admin notification table, no data, no link", async () => {
  const n = (await db.query(`select title, message, type, data from "${A}".admin_notifications where type='export' order by created_at desc`)).rows;
  assert.ok(n.length >= 3);
  assert.ok(n.every((x) => x.title === "Export ready" && /^Your Payments export \((XLSX|CSV)\) is ready for download\.$/.test(x.message)));
  assert.ok(n.every((x) => !/https?:|\/api\/|Partner|EXP-PLOT/.test(JSON.stringify(x))), "no URLs and no record data");
  assert.ok(n.some((x) => x.data.job_id === ids.j1));
});

test("e-mail: completion mail goes once to the requester only, link = BASE_URL + download path, private; failures and a dead mail server never harm the job", async () => {
  await stop(ids.worker);
  const smtp = await startSmtpSink();
  const BASE = "https://exports.example.invalid";
  const mailEnv = { EXPORT_EMAIL_ENABLED: "true", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.port), SMTP_USER: "exports@example.invalid", SMTP_PASSWORD: "x", BASE_URL: BASE, EXPORT_EMAIL_TIMEOUT_MS: "2000" };
  ids.worker = await startWorker(mailEnv);
  const j = await create(tokenA, { module: "payments", format: "csv", filters: { start_date: "2026-03-01", end_date: "2026-03-02" } });
  assert.equal(j.status, 202);
  const id = j.json.data.job_id;
  assert.equal((await waitDone(tokenA, id)).status, "completed");
  await waitFor(() => smtp.messages.length >= 1, 15000, 100);
  await sleep(1500); // a duplicate would arrive by now
  assert.equal(smtp.messages.length, 1, "exactly one e-mail for one completed job");
  const m = smtp.messages[0];
  const body = unqp(m.raw);
  assert.deepEqual(m.to, ["exp-a@example.invalid"], "only the requester, in his own tenant");
  assert.match(body, /Subject: Export ready/);
  assert.ok(body.includes(`${BASE}/api/exports/${id}/download`), "download address built from BASE_URL");
  assert.doesNotMatch(body, /localhost|127\.0\.0\.1|token=|Bearer|\/var\/|\.csv|Exp Test|exp-b@/i, "no local address, token, file path or other tenant");
  // the address is private: it needs a signed-in user of this tenant who owns the job
  const dlPath = `/api/exports/${id}/download`;
  assert.equal((await call(null, dlPath)).status, 401);
  assert.equal((await call(tokenB, dlPath)).status, 404, "another tenant's admin cannot reach it");
  assert.equal((await call(empTok, dlPath)).status, 404, "an employee of the same tenant who did not request it cannot reach it");
  const own = await call(tokenA, dlPath);
  assert.equal(own.status, 200);
  assert.match(own.headers.get("content-disposition"), /attachment/);

  // an employee requester gets the mail at his own address
  const je = await create(empTok, { module: "payments", format: "csv", filters: { start_date: "2026-03-01", end_date: "2026-03-02" } });
  assert.equal(je.status, 202);
  assert.equal((await waitDone(empTok, je.json.data.job_id)).status, "completed");
  await waitFor(() => smtp.messages.length >= 2, 15000, 100);
  assert.deepEqual(smtp.messages[1].to, ["emp1@exp.invalid"]);

  // a failed export (requester deactivated before the worker runs it) sends no success mail and no mail at all
  await stop(ids.worker);
  const before = smtp.messages.length;
  const jf = await create(emp2Tok, { module: "payments", format: "csv" });
  assert.equal(jf.status, 202);
  await db.query(`update "${A}".employee_accounts set is_active=false where id=$1`, [ids.emp2]);
  ids.worker = await startWorker(mailEnv);
  await waitFor(async () => (await jobRow(A, jf.json.data.job_id)).status === "failed", 30000, 200);
  await sleep(1500);
  assert.equal(smtp.messages.length, before, "no e-mail for a failed export of a deactivated user");
  await db.query(`update "${A}".employee_accounts set is_active=true where id=$1`, [ids.emp2]);

  // dead mail server: the export still completes promptly and stays completed
  await stop(ids.worker);
  await smtp.close();
  ids.worker = await startWorker(mailEnv);
  const t0 = Date.now();
  const jd = await create(tokenA, { module: "payments", format: "csv", filters: { start_date: "2026-03-01", end_date: "2026-03-02" } });
  const dd = await waitDone(tokenA, jd.json.data.job_id);
  assert.equal(dd.status, "completed");
  assert.ok(Date.now() - t0 < 15000);
  await sleep(500);
  assert.equal((await jobRow(A, jd.json.data.job_id)).status, "completed", "an e-mail failure does not touch the job");
  assert.equal((await call(tokenA, `/api/exports/${jd.json.data.job_id}/download`)).status, 200);
  await sleep(3000);
  assert.match(ids.worker.out, /e-mail notification failed/);
  assert.doesNotMatch(ids.worker.out, /exp-a@example\.invalid/, "the address is not logged");
  await stop(ids.worker);
  ids.worker = await startWorker(); // back to the default worker for the remaining tests
});

test("deactivated user: the worker re-checks authorisation and refuses; no file is produced", async () => {
  await stop(ids.worker);
  const j = await create(emp2Tok, { module: "payments", format: "csv" }); assert.equal(j.status, 202);
  await db.query(`update "${A}".employee_accounts set is_active=false where id=$1`, [ids.emp2]);
  ids.worker = await startWorker();
  // (the API would now answer 401 for this employee; the job is checked by the worker as the actual requester)
  await waitFor(async () => ["failed", "completed"].includes((await jobRow(A, j.json.data.job_id)).status), 30000, 200);
  const row = await jobRow(A, j.json.data.job_id);
  assert.equal(row.status, "failed"); assert.equal(row.error_message, "You are no longer allowed to run this export."); assert.equal(row.file_reference, null);
  assert.equal(row.attempts <= 1, true, "not retried");
  assert.equal((await call(emp2Tok, `/api/exports/${j.json.data.job_id}`)).status, 401, "the disabled employee's token no longer works at all");
  const fail = (await db.query(`select message from "${A}".admin_notifications where type='export' and data->>'job_id'=$1`, [j.json.data.job_id])).rows;
  assert.equal(fail.length, 1); assert.match(fail[0].message, /could not be completed/);
});

test("PostgreSQL connection killed mid-export: job is retried and finishes with a complete, correct file", async () => {
  await db.query(`insert into "${A}".payments (user_id, amount, "date", description) select (array[$1,$2])[1+(g%2)]::uuid, g, timestamptz '2026-01-01' - (g || ' seconds')::interval, 'BIG '||g from generate_series(1, ${BIG}) g`, [ids.p1, ids.p2]);
  const total = (await db.query(`select count(*)::int n from "${A}".payments`)).rows[0].n;
  const j = await create(tokenA, { module: "payments", format: "xlsx", filters: { search: "BIG" } }); assert.equal(j.status, 202); ids.big = j.json.data.job_id;
  await waitFor(async () => { const s = await status(tokenA, ids.big); return s && s.status === "processing" && s.processed_records > 0; }, 30000, 50);
  const killed = (await db.query(`select count(*)::int n from (select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'farmyieldiq-export-worker' and pid <> pg_backend_pid()) t`)).rows[0].n;
  assert.ok(killed >= 1, "a worker connection was terminated");
  const done = await waitDone(tokenA, ids.big, 120000);
  assert.equal(done.status, "completed", JSON.stringify(done));
  const row = await jobRow(A, ids.big); assert.ok(row.attempts >= 2, `retried (attempts=${row.attempts})`);
  assert.equal(done.processed_records, BIG);
  const { rows, sheets } = await parseXlsx((await download(tokenA, ids.big)).buf);
  assert.equal(rows.length, BIG); assert.equal(new Set(rows.map((r) => r[0])).size, BIG, "no duplicate and no missing row after the retry");
  assert.ok(total > BIG);
  const parts = fs.readdirSync(await aDir()).filter((f) => f.endsWith(".part"));
  assert.deepEqual(parts, [], "no partial file left");
});

test("worker killed hard mid-export (restart during processing): another worker takes the job over; one correct file, no leftovers", async () => {
  const j = await create(tokenA, { module: "payments", format: "xlsx", filters: { search: "BIG", user_id: ids.p1 } }); assert.equal(j.status, 202);
  const id = j.json.data.job_id;
  await waitFor(async () => { const s = await status(tokenA, id); return s && s.status === "processing" && s.processed_records > 0; }, 30000, 50);
  await stop(ids.worker);                                   // kill -9: no cleanup code runs
  const mid = await jobRow(A, id); assert.equal(mid.status, "processing", "the job is stuck 'processing' while no worker is alive");
  await sleep(500);
  ids.worker = await startWorker();                          // restart: BullMQ's stalled-job detection hands the job over
  const done = await waitDone(tokenA, id, 120000);
  assert.equal(done.status, "completed", JSON.stringify(done));
  const expectedN = (await db.query(`select count(*)::int n from "${A}".payments where user_id=$1 and description ilike '%BIG%'`, [ids.p1])).rows[0].n;
  const { rows } = await parseXlsx((await download(tokenA, id)).buf);
  assert.equal(rows.length, expectedN); assert.equal(new Set(rows.map((r) => r[0])).size, expectedN);
  const dir = await aDir();
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".part")), [], "the abandoned .part file was discarded");
  const finals = (await db.query(`select file_reference from "${A}".export_jobs where file_reference is not null`)).rows.map((r) => r.file_reference.split("/")[1]);
  assert.deepEqual(fs.readdirSync(dir).sort(), finals.sort(), "every file on disk belongs to exactly one completed job (no orphans)");
});

// ---- Real POSIX signals. Windows cannot deliver SIGTERM/SIGINT to a child (it always kills it), so these two tests run
// only on Linux/macOS (staging or CI) and are reported as skipped elsewhere.
const POSIX = process.platform !== "win32";
const exited = (c, ms = 90000) => new Promise((resolve, reject) => {
  if (c.exitCode !== null) return resolve({ code: c.exitCode, signal: c.signalCode });
  const t = setTimeout(() => reject(new Error("process did not exit: " + c.out.slice(-800))), ms);
  c.once("exit", (code, signal) => { clearTimeout(t); resolve({ code, signal }); });
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  test(`${sig} to the worker during an export: no new jobs are taken, the running export finishes, the worker exits 0`, { skip: !POSIX && "needs a POSIX signal (Linux/macOS)" }, async () => {
    await stop(ids.worker);
    ids.worker = await startWorker();
    const j = await create(tokenA, { module: "payments", format: "xlsx", filters: { search: "BIG", user_id: ids.p1 } });
    assert.equal(j.status, 202);
    const id = j.json.data.job_id;
    await waitFor(async () => { const s = await status(tokenA, id); return s && s.status === "processing" && s.processed_records > 0; }, 30000, 50);
    const w = ids.worker;
    w.kill(sig);
    const extra = await create(tokenA, { module: "payments", format: "csv", filters: { search: "BIG", user_id: ids.p1 } });
    assert.equal(extra.status, 202, "the API keeps queueing while the worker shuts down");
    const { code } = await exited(w, 120000);
    assert.equal(code, 0, "clean exit: " + w.out.slice(-600));
    assert.match(w.out, new RegExp(`\\[exports\\] ${sig} received: shutting down`));
    assert.match(w.out, /stopped cleanly/);
    const done = await jobRow(A, id);
    assert.equal(done.status, "completed", "the running export was allowed to finish");
    const queued = await jobRow(A, extra.json.data.job_id);
    assert.equal(queued.status, "queued", "the second job was NOT started by the stopping worker");
    ids.worker = await startWorker();                       // a new worker picks the waiting job up
    assert.equal((await waitDone(tokenA, extra.json.data.job_id, 120000)).status, "completed");
  });
}

test("SIGTERM to the worker with a too-short grace period: exit code 1, the job is NOT lost, another worker completes it", { skip: !POSIX && "needs a POSIX signal (Linux/macOS)" }, async () => {
  await stop(ids.worker);
  const w = await startWorker({ EXPORT_SHUTDOWN_GRACE_MS: "300" });
  ids.worker = w;
  const j = await create(tokenA, { module: "payments", format: "xlsx", filters: { search: "BIG", user_id: ids.p2 } });
  const id = j.json.data.job_id;
  await waitFor(async () => { const s = await status(tokenA, id); return s && s.status === "processing" && s.processed_records > 0; }, 30000, 50);
  w.kill("SIGTERM");
  const { code } = await exited(w, 20000);
  assert.equal(code, 1, "forced exit after the grace period");
  assert.match(w.out, /grace period exceeded/);
  ids.worker = await startWorker();                          // stalled-job recovery hands the job over
  const done = await waitDone(tokenA, id, 120000);
  assert.equal(done.status, "completed", JSON.stringify(done));
  const dir = await aDir();
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".part")), []);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  test(`${sig} to the API: stops accepting connections, the in-flight request finishes, database pool closes, exit 0`, { skip: !POSIX && "needs a POSIX signal (Linux/macOS)" }, async () => {
    const port = 5093;
    const api = await startApi(port, { REDIS_ENABLED: "false", SHUTDOWN_GRACE_MS: "10000" });
    // an in-flight request that stays open: headers + part of the body of a login request
    const payload = JSON.stringify({ email: "nobody@example.invalid", password: "x" }).padEnd(80, " ");
    const sock = net.connect(port, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    let reply = "";
    sock.on("data", (d) => { reply += d; });
    sock.write(`POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 80\r\nConnection: close\r\n\r\n${payload.slice(0, 20)}`);
    await sleep(300);
    api.kill(sig);
    await sleep(500);
    const refused = await new Promise((resolve) => { const s = net.connect(port, "127.0.0.1"); s.on("connect", () => { s.destroy(); resolve(false); }); s.on("error", () => resolve(true)); });
    assert.equal(refused, true, "no new connection is accepted after the signal");
    assert.equal(api.exitCode, null, "still waiting for the in-flight request");
    sock.write(payload.slice(20));                           // the client finishes its request
    await new Promise((r) => sock.once("close", r));
    assert.match(reply, /^HTTP\/1\.1 (400|401|403|404|200)/, "the in-flight request got a real answer: " + reply.slice(0, 80));
    const { code } = await exited(api, 15000);
    assert.equal(code, 0, api.out.slice(-600));
    assert.match(api.out, new RegExp(`\\[api\\] ${sig} received: shutting down`));
    assert.match(api.out, /close PostgreSQL pool: done/);
    assert.match(api.out, /stopped cleanly/);
  });
}

test("cancel a RUNNING export: worker stops, no file", async () => {
  const j = await create(tokenA, { module: "payments", format: "xlsx", filters: { search: "BIG", user_id: ids.p2 } }); const id = j.json.data.job_id;
  await waitFor(async () => { const s = await status(tokenA, id); return s && s.status === "processing" && s.processed_records > 0; }, 30000, 50);
  assert.equal((await call(tokenA, `/api/exports/${id}/cancel`, { method: "POST" })).status, 200);
  await waitFor(async () => { const row = await jobRow(A, id); return row.status === "cancelled"; }, 10000);
  await sleep(1500);
  const row = await jobRow(A, id); assert.equal(row.status, "cancelled"); assert.equal(row.file_reference, null);
  const dir = await aDir();
  assert.ok(!fs.readdirSync(dir).some((f) => f.startsWith(id)), "no partial file for the cancelled job");
});

test("Redis unavailable: the API answers 503 quickly, creates no job row, and keeps serving everything else", async () => {
  const before = (await db.query(`select count(*)::int n from "${A}".export_jobs`)).rows[0].n;
  const api = await startApi(5091, { REDIS_PORT: "6390", REDIS_ENABLED: "false" });
  const t0 = Date.now();
  const r = await call(tokenA, "/api/exports", { method: "POST", body: { module: "payments", format: "csv", filters: { search: "redisdown" } } }, "http://localhost:5091");
  assert.equal(r.status, 503); assert.equal(r.json.code, "EXPORT_QUEUE_UNAVAILABLE"); assert.ok(Date.now() - t0 < 5000, "fails fast, does not hang");
  assert.equal((await db.query(`select count(*)::int n from "${A}".export_jobs`)).rows[0].n, before, "no orphan job row");
  assert.equal((await call(tokenA, "/api/payments?limit=5", {}, "http://localhost:5091")).status, 200, "normal API still works without Redis");
  assert.equal((await call(tokenA, "/api/exports?limit=5", {}, "http://localhost:5091")).status, 200, "history (database only) still works");
  await stop(api);
});

test("exports disabled by configuration: 503 EXPORTS_DISABLED, nothing created", async () => {
  const api = await startApi(5092, { EXPORTS_ENABLED: "false" });
  const r = await call(tokenA, "/api/exports", { method: "POST", body: { module: "payments", format: "csv" } }, "http://localhost:5092");
  assert.equal(r.status, 503); assert.equal(r.json.code, "EXPORTS_DISABLED");
  await stop(api);
});

test("existing application APIs are unaffected (payments list, partners, dashboard)", async () => {
  for (const p of ["/api/payments?limit=5", "/api/partners?limit=5", "/api/plots?limit=5", "/api/dashboard/stats", "/api/health"]) {
    const r = await call(tokenA, p); assert.equal(r.status, 200, p);
  }
  const pays = await call(tokenA, "/api/payments?limit=10"); assert.equal(pays.json.data.length, 10);
});
