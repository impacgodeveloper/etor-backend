import test from "node:test";
import assert from "node:assert/strict";
import { createNotifier, buildEmail, downloadUrlFor } from "../../src/exports/notifications.js";

const mod = { label: "Payments" };
const job = (over = {}) => ({ id: "11111111-1111-4111-8111-111111111111", module: "payments", format: "xlsx", requested_by: "22222222-2222-4222-8222-222222222222", requested_by_type: "admin", ...over });
const quietLog = () => { const lines = []; return { lines, error: (m) => lines.push(String(m)) }; };
const fakePool = ({ email = "owner@example.invalid", insertFails = false, calls = [] } = {}) => ({
  calls,
  query: async (sql, params) => {
    calls.push({ sql, params });
    if (/INSERT INTO/.test(sql)) { if (insertFails) throw Object.assign(new Error("db down"), { code: "57P01" }); return { rows: [] }; }
    return { rows: email ? [{ e: email }] : [] };
  },
});
const cfg = (over = {}) => ({ emailEnabled: true, publicBaseUrl: "https://app.example.invalid", emailTimeoutMs: 1000, ...over });
const sink = () => { const sent = []; return { sent, mailer: async (m) => { sent.push(m); } }; };

test("completed export: one e-mail to the requester with the download address built from BASE_URL", async () => {
  const { sent, mailer } = sink();
  await createNotifier({ pool: fakePool(), cfg: cfg(), log: quietLog(), mailer }).notify("tenant_a", job(), mod, "completed");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.invalid");
  assert.equal(sent[0].subject, "Export ready");
  assert.match(sent[0].text, /Download address: https:\/\/app\.example\.invalid\/api\/exports\/11111111-1111-4111-8111-111111111111\/download/);
  assert.doesNotMatch(sent[0].text, /token|localhost|127\.0\.0\.1|tenant_a|\.xlsx|\/var\//i, "no token, local address, tenant name or file path");
});

test("trailing slash in BASE_URL is handled; no BASE_URL means no link at all (never a guessed address)", () => {
  assert.equal(downloadUrlFor({ publicBaseUrl: "https://x.example.invalid" }, job()), "https://x.example.invalid/api/exports/11111111-1111-4111-8111-111111111111/download");
  assert.equal(downloadUrlFor({ publicBaseUrl: "" }, job()), null);
  const mail = buildEmail({ title: "Export ready", message: "m" }, "completed", null);
  assert.doesNotMatch(mail.text, /https?:/);
});

test("failed export: failure e-mail, never a download address or a success message", async () => {
  const { sent, mailer } = sink();
  await createNotifier({ pool: fakePool(), cfg: cfg(), log: quietLog(), mailer }).notify("tenant_a", job(), mod, "failed");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "Export failed");
  assert.doesNotMatch(sent[0].text, /ready|download address|https?:/i);
});

test("the requester is looked up inside the job's own tenant (admin and employee), and only while active", async () => {
  const calls = [];
  const { mailer } = sink();
  const n = createNotifier({ pool: fakePool({ calls }), cfg: cfg(), log: quietLog(), mailer });
  await n.notify("tenant_a", job(), mod, "completed");
  const adminLookup = calls.find((c) => /public\.admin_users/.test(c.sql));
  assert.deepEqual(adminLookup.params, ["22222222-2222-4222-8222-222222222222", "tenant_a"]);
  assert.match(adminLookup.sql, /is_active IS NOT FALSE/);
  await n.notify("tenant_a", job({ requested_by_type: "employee" }), mod, "completed");
  const empLookup = calls.find((c) => /employee_accounts/.test(c.sql));
  assert.match(empLookup.sql, /"tenant_a"\.employee_accounts/); assert.match(empLookup.sql, /is_active IS NOT FALSE/);
});

test("a deactivated or unknown requester gets no e-mail", async () => {
  const { sent, mailer } = sink();
  await createNotifier({ pool: fakePool({ email: null }), cfg: cfg(), log: quietLog(), mailer }).notify("tenant_a", job(), mod, "completed");
  assert.equal(sent.length, 0);
});

test("EXPORT_EMAIL_ENABLED=false sends nothing (the in-app notice is still written)", async () => {
  const { sent, mailer } = sink(); const pool = fakePool();
  await createNotifier({ pool, cfg: cfg({ emailEnabled: false }), log: quietLog(), mailer }).notify("tenant_a", job(), mod, "completed");
  assert.equal(sent.length, 0);
  assert.ok(pool.calls.some((c) => /INSERT INTO "tenant_a"\.admin_notifications/.test(c.sql)));
});

test("a failing mail server is logged without the recipient address and never throws", async () => {
  const log = quietLog();
  const mailer = async () => { throw Object.assign(new Error("550 mailbox owner@example.invalid unavailable"), { code: "EENVELOPE" }); };
  await createNotifier({ pool: fakePool(), cfg: cfg(), log, mailer }).notify("tenant_a", job(), mod, "completed");
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], /e-mail notification failed/);
  assert.doesNotMatch(log.lines[0], /owner@example\.invalid/);
});

test("a hanging mail server is abandoned after the time limit", async () => {
  const log = quietLog(); const t0 = Date.now();
  await createNotifier({ pool: fakePool(), cfg: cfg({ emailTimeoutMs: 1000 }), log, mailer: () => new Promise(() => {}) }).notify("tenant_a", job(), mod, "completed");
  const ms = Date.now() - t0;
  assert.ok(ms >= 900 && ms < 3000, `returned after ${ms} ms`);
  assert.match(log.lines[0], /ETIMEDOUT/);
});

test("the in-app notice failing does not stop the e-mail", async () => {
  const { sent, mailer } = sink();
  await createNotifier({ pool: fakePool({ insertFails: true }), cfg: cfg(), log: quietLog(), mailer }).notify("tenant_a", job(), mod, "completed");
  assert.equal(sent.length, 1);
});

test("an unsafe tenant name is refused before any query", async () => {
  const { sent, mailer } = sink(); const pool = fakePool();
  await createNotifier({ pool, cfg: cfg(), log: quietLog(), mailer }).notify('x"; drop schema public; --', job(), mod, "completed");
  assert.equal(sent.length, 0); assert.equal(pool.calls.length, 0);
});
