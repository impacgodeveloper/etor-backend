// HTTP-level tests of the real cacheRoute / cacheInvalidation middleware against a small
// Express app with a fake auth layer. Needs Redis (skipped when none is reachable).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import express from "express";
import Redis from "ioredis";

process.env.REDIS_ENABLED = "true";
process.env.REDIS_KEY_PREFIX = "fyiqhttp";
process.env.REDIS_DB = process.env.REDIS_TEST_DB || "15";
process.env.REDIS_TTL_JITTER = "0";
process.env.REDIS_POOL_SIZE = "2";
const HOST = process.env.REDIS_HOST || "127.0.0.1";
const PORT = Number(process.env.REDIS_PORT || 6379);

const { initCache, shutdownCache, resetStats, stats } = await import("../../src/cache/cache.js");
const { getClient } = await import("../../src/cache/redisClient.js");
const { cacheRoute, cacheInvalidation } = await import("../../src/cache/routeCache.js");

const reachable = await new Promise((resolve) => {
  const s = net.connect({ host: HOST, port: PORT, timeout: 800 });
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("error", () => resolve(false));
  s.once("timeout", () => { s.destroy(); resolve(false); });
});
const opts = { skip: reachable ? false : `no Redis at ${HOST}:${PORT}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "database": rows per tenant, plus a counter of how many times a handler (i.e. the DB) ran.
const db = { a: { plots: [{ id: 1 }] }, b: { plots: [{ id: 100 }, { id: 101 }] } };
const handlerRuns = { plots: 0, flaky: 0, dfms: 0, dash: 0 };
let flakyFailures = 1;
let server, base, raw;

before(async () => {
  if (!reachable) return;
  initCache(process.env);
  raw = new Redis({ host: HOST, port: PORT, password: process.env.REDIS_PASSWORD || undefined, db: Number(process.env.REDIS_DB) });
  await raw.flushdb();
  for (let i = 0; i < 50 && !getClient(); i++) await sleep(50);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { // fake auth: the real one sets req.user from the JWT
    if (req.headers["x-tenant"]) req.user = { id: req.headers["x-user"] || "u1", tenant_schema: req.headers["x-tenant"] };
    next();
  });
  app.use(cacheInvalidation);
  const T = (req) => db[req.user.tenant_schema];

  app.get("/api/plots", cacheRoute({ name: "plots", deps: ["plots"], ttl: 60 }), (req, res) => {
    handlerRuns.plots++;
    const rows = T(req).plots;
    res.status(200).json({ success: true, count: rows.length, filter: req.query.status || null, data: rows });
  });
  app.post("/api/plots", (req, res) => { T(req).plots.push({ id: Date.now() }); res.status(201).json({ success: true }); });
  app.delete("/api/plots/:id", (req, res) => { T(req).plots.pop(); res.status(200).json({ success: true }); });

  app.get("/api/layouts", cacheRoute({ name: "flaky", deps: ["layouts"], ttl: 60 }), (req, res) => {
    handlerRuns.flaky++;
    if (flakyFailures-- > 0) return res.status(500).json({ success: false, message: "db down" });
    res.status(200).json({ success: true, data: [] });
  });
  app.get("/api/cows/dfms/list", cacheRoute({
    name: "dfms", scope: "global", ttl: 60, shouldStore: (s, b) => s === 200 && b?.available === true,
  }), (req, res) => { handlerRuns.dfms++; res.status(200).json({ success: true, available: handlerRuns.dfms > 1, data: [] }); });
  app.get("/api/partner/dashboard", cacheRoute({ name: "dash", scope: "user", deps: ["plots"], ttl: 60 }),
    (req, res) => { handlerRuns.dash++; res.status(200).json({ success: true, forUser: req.user.id }); });

  await new Promise((r) => (server = app.listen(0, "127.0.0.1", r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (raw) { await raw.flushdb(); await raw.quit(); }
  await shutdownCache();
});

const get = (path, headers = {}) => fetch(base + path, { headers: { "x-tenant": "a", ...headers } });
const send = (method, path, headers = {}) => fetch(base + path, { method, headers: { "x-tenant": "a", ...headers } });

test("first GET is a MISS (handler runs), second is a HIT (handler skipped)", opts, async () => {
  resetStats();
  const r1 = await get("/api/plots");
  assert.equal(r1.headers.get("x-cache"), "MISS");
  const b1 = await r1.json();
  const r2 = await get("/api/plots");
  assert.equal(r2.headers.get("x-cache"), "HIT");
  assert.deepEqual(await r2.json(), b1, "identical body");
  assert.equal(handlerRuns.plots, 1);
});

test("tenants are isolated: tenant b never receives tenant a's cached list", opts, async () => {
  const a = await (await get("/api/plots")).json();
  const b = await (await get("/api/plots", { "x-tenant": "b" })).json();
  assert.equal(a.data.length, 1);
  assert.equal(b.data.length, 2);
  assert.equal(b.data[0].id, 100);
});

test("query string is part of the key", opts, async () => {
  const x = await (await get("/api/plots?status=Sold")).json();
  const y = await (await get("/api/plots?status=Available")).json();
  assert.equal(x.filter, "Sold");
  assert.equal(y.filter, "Available");
});

test("CREATE: the very next read after the write response sees the new row", opts, async () => {
  await get("/api/plots"); // warm
  const w = await send("POST", "/api/plots");
  assert.equal(w.status, 201);
  const after = await (await get("/api/plots")).json();
  assert.equal(after.count, 2, "no stale list after a successful write");
  assert.equal((await get("/api/plots")).headers.get("x-cache"), "HIT", "and it is cached again");
});

test("DELETE: list is refreshed too", opts, async () => {
  await get("/api/plots");
  await send("DELETE", "/api/plots/1");
  assert.equal((await (await get("/api/plots")).json()).count, 1);
});

test("a write by tenant a does not evict tenant b's cache", opts, async () => {
  await get("/api/plots", { "x-tenant": "b" });
  const runs = handlerRuns.plots;
  await send("POST", "/api/plots");
  const r = await get("/api/plots", { "x-tenant": "b" });
  assert.equal(r.headers.get("x-cache"), "HIT");
  assert.equal(handlerRuns.plots, runs);
});

test("error responses are never cached", opts, async () => {
  const r1 = await get("/api/layouts");
  assert.equal(r1.status, 500);
  const r2 = await get("/api/layouts");
  assert.equal(r2.status, 200, "second call reached the handler again and succeeded");
  assert.equal(handlerRuns.flaky, 2);
  assert.equal((await get("/api/layouts")).headers.get("x-cache"), "HIT", "the success is cached");
});

test("shouldStore: DFMS 'unavailable' answers are not cached, 'available' ones are", opts, async () => {
  const r1 = await (await get("/api/cows/dfms/list")).json();
  assert.equal(r1.available, false);
  const r2 = await (await get("/api/cows/dfms/list")).json();
  assert.equal(r2.available, true, "re-asked because the first answer was not cacheable");
  const r3 = await get("/api/cows/dfms/list");
  assert.equal(r3.headers.get("x-cache"), "HIT");
  assert.equal(handlerRuns.dfms, 2);
});

test("user-scoped entries are per user", opts, async () => {
  const u1 = await (await get("/api/partner/dashboard", { "x-user": "p1" })).json();
  const u2 = await (await get("/api/partner/dashboard", { "x-user": "p2" })).json();
  assert.equal(u1.forUser, "p1");
  assert.equal(u2.forUser, "p2");
  assert.equal((await get("/api/partner/dashboard", { "x-user": "p1" })).headers.get("x-cache"), "HIT");
});

test("concurrent identical requests run the handler once", opts, async () => {
  const before = handlerRuns.plots;
  await send("POST", "/api/plots"); // invalidate
  const rs = await Promise.all(Array.from({ length: 50 }, () => get("/api/plots")));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(handlerRuns.plots - before, 1);
  assert.ok(stats.coalesced > 0);
});

test("x-cache-bypass header skips the cache (non-production only)", opts, async () => {
  const r = await get("/api/plots", { "x-cache-bypass": "1" });
  assert.equal(r.headers.get("x-cache"), null);
});
