import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { requestMetrics, recordQuery, metricsSnapshot, resetMetrics } from "../../src/monitoring/metrics.js";

const fakeRes = (status = 200, len = 1024) => Object.assign(new EventEmitter(), { statusCode: status, getHeader: () => String(len) });
const run = async (mw, req, res, ms) => { mw(req, res, () => {}); await new Promise((r) => (ms ? setTimeout(r, ms) : setImmediate(r))); res.emit("finish"); };
const quiet = { warn: () => {}, error: () => {} };

test("records per route PATTERN, never the real URL (ids, search terms and tokens are not stored)", async () => {
  resetMetrics();
  const mw = requestMetrics(quiet);
  await run(mw, { method: "GET", baseUrl: "", originalUrl: "/api/plots/123e4567?token=SECRET&search=ravi", route: { path: "/api/plots/:id" } }, fakeRes(), 1);
  const snap = JSON.stringify(metricsSnapshot());
  assert.match(snap, /GET \/api\/plots\/:id/);
  assert.doesNotMatch(snap, /123e4567|SECRET|ravi/);
});

test("counts requests, 4xx and 5xx separately and computes an error rate", async () => {
  resetMetrics();
  const mw = requestMetrics(quiet);
  const req = () => ({ method: "GET", baseUrl: "", route: { path: "/api/x" } });
  for (const st of [200, 200, 404, 500]) await run(mw, req(), fakeRes(st), 0);
  const r = metricsSnapshot().busiestRoutes[0];
  assert.equal(r.requests, 4); assert.equal(r.errors4xx, 1); assert.equal(r.errors5xx, 1); assert.equal(r.errorRate, 25);
});

test("percentiles come from buckets and never under-report", async () => {
  resetMetrics();
  const mw = requestMetrics(quiet);
  const req = () => ({ method: "GET", baseUrl: "", route: { path: "/api/p" } });
  // 19 fast requests and 1 slow one (~120 ms) -> p50 small, p99 covers the slow one
  for (let i = 0; i < 19; i++) await run(mw, req(), fakeRes(), 0);
  await run(mw, req(), fakeRes(), 120);
  const r = metricsSnapshot().slowestRoutes[0];
  assert.ok(r.p50 <= 10, `p50 ${r.p50}`); assert.ok(r.p99 >= 100, `p99 ${r.p99}`); assert.ok(r.max >= 100);
});

test("slow requests are logged once with route pattern and status only", async () => {
  resetMetrics();
  process.env.SLOW_REQUEST_MS = "5";
  const lines = []; const mw = requestMetrics({ warn: (m) => lines.push(m) });
  await run(mw, { method: "POST", baseUrl: "", originalUrl: "/api/x?password=hunter2", route: { path: "/api/x" } }, fakeRes(201), 15);
  delete process.env.SLOW_REQUEST_MS;
  assert.equal(lines.length, 1); assert.match(lines[0], /slow request POST \/api\/x -> 201/); assert.doesNotMatch(lines[0], /hunter2/);
  assert.equal(metricsSnapshot().totals.slowRequests, 1);
});

test("database queries are tracked per operation+table (no SQL, no parameters), slow ones counted", () => {
  resetMetrics();
  process.env.SLOW_QUERY_MS = "100";
  const lines = [];
  recordQuery({ op: "SELECT", table: "plots", ms: 5, log: { warn: (m) => lines.push(m) } });
  recordQuery({ op: "SELECT", table: "plots", ms: 250, log: { warn: (m) => lines.push(m) } });
  recordQuery({ op: "INSERT", table: "payments", ms: 3, error: true });
  delete process.env.SLOW_QUERY_MS;
  const s = metricsSnapshot();
  const plots = s.mostFrequentQueries.find((q) => q.query === "SELECT plots");
  assert.equal(plots.count, 2); assert.equal(plots.slow, 1); assert.ok(plots.p99 >= 250);
  assert.equal(s.slowestQueries[0].query, "SELECT plots"); assert.equal(s.totals.queryErrors, 1);
  assert.equal(lines.length, 1);
});

test("pool utilisation is reported and memory stays bounded for unknown routes", async () => {
  resetMetrics();
  const mw = requestMetrics(quiet);
  for (let i = 0; i < 700; i++) await run(mw, { method: "GET", baseUrl: "", route: { path: `/api/r${i}` } }, fakeRes(), 0);
  const s = metricsSnapshot({ pool: { totalCount: 4, idleCount: 3, waitingCount: 1, options: { max: 10 } } });
  assert.deepEqual(s.pool, { total: 4, idle: 3, waiting: 1, max: 10 });
  assert.ok(s.totals.requests <= 700);
  const unmatched = requestMetrics(quiet);
  resetMetrics();
  await run(unmatched, { method: "GET", baseUrl: "", originalUrl: "/secret/abc" }, fakeRes(404), 0);
  assert.match(JSON.stringify(metricsSnapshot()), /\(no matching route\)/);
  assert.doesNotMatch(JSON.stringify(metricsSnapshot()), /secret\/abc/);
});

test("METRICS_ENABLED=false turns collection off", async () => {
  resetMetrics();
  process.env.METRICS_ENABLED = "false";
  await run(requestMetrics(quiet), { method: "GET", baseUrl: "", route: { path: "/api/off" } }, fakeRes(), 0);
  recordQuery({ op: "SELECT", table: "t", ms: 1 });
  delete process.env.METRICS_ENABLED;
  assert.equal(metricsSnapshot().totals.requests, 0); assert.equal(metricsSnapshot().mostFrequentQueries.length, 0);
});
