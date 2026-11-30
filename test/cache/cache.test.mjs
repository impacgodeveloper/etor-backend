// Cache behaviour tests. They need a Redis on REDIS_HOST:REDIS_PORT (default 127.0.0.1:6379)
// and are skipped (not failed) when none is reachable. They use their own key prefix and a
// separate Redis DB number (15), so they never touch application cache entries.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import Redis from "ioredis";

process.env.REDIS_ENABLED = "true";
process.env.REDIS_KEY_PREFIX = "fyiqtest";
process.env.REDIS_DB = process.env.REDIS_TEST_DB || "15";
process.env.REDIS_TTL_JITTER = "0";
process.env.REDIS_POOL_SIZE = "2";
const HOST = process.env.REDIS_HOST || "127.0.0.1";
const PORT = Number(process.env.REDIS_PORT || 6379);

const { initCache, shutdownCache, cached, invalidate, stats, resetStats, getCacheStats, cacheConfig } =
  await import("../../src/cache/cache.js");
const { getClient } = await import("../../src/cache/redisClient.js");
const { resolveInvalidation } = await import("../../src/cache/routeCache.js");

const reachable = await new Promise((resolve) => {
  const s = net.connect({ host: HOST, port: PORT, timeout: 800 });
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("error", () => resolve(false));
  s.once("timeout", () => { s.destroy(); resolve(false); });
});
const opts = { skip: reachable ? false : `no Redis at ${HOST}:${PORT}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let raw;

before(async () => {
  if (!reachable) return;
  initCache(process.env);
  raw = new Redis({ host: HOST, port: PORT, password: process.env.REDIS_PASSWORD || undefined, db: Number(process.env.REDIS_DB) });
  await raw.flushdb(); // test DB only (db 15), never the application's db
  for (let i = 0; i < 50 && !getClient(); i++) await sleep(50);
});
after(async () => {
  if (raw) { await raw.flushdb(); await raw.quit(); }
  await shutdownCache();
});

test("connectivity: pool is ready and Redis answers PING", opts, async () => {
  assert.ok(getClient(), "a ready connection exists");
  assert.equal(await getClient().ping(), "PONG");
});

test("create + retrieve: second call is served from cache", opts, async () => {
  resetStats();
  let calls = 0;
  const loader = async () => { calls++; return { rows: [1, 2, 3] }; };
  const spec = { tenant: "t1", name: "list", deps: ["plots"], ttl: 30 };
  assert.deepEqual(await cached(spec, loader), { rows: [1, 2, 3] });
  assert.deepEqual(await cached(spec, loader), { rows: [1, 2, 3] });
  assert.equal(calls, 1);
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 1);
});

test("expiration: entry disappears after its TTL", opts, async () => {
  let calls = 0;
  const spec = { tenant: "t1", name: "ttl", ttl: 1 };
  await cached(spec, async () => ++calls);
  await cached(spec, async () => ++calls);
  assert.equal(calls, 1);
  await sleep(1300);
  await cached(spec, async () => ++calls);
  assert.equal(calls, 2, "reloaded after expiry");
});

test("different params / tenants never share an entry (tenant isolation)", opts, async () => {
  const mk = (tenant, params) => ({ tenant, name: "iso", deps: ["plots"], params, ttl: 30 });
  assert.equal(await cached(mk("tenantA", { q: 1 }), async () => "A1"), "A1");
  assert.equal(await cached(mk("tenantB", { q: 1 }), async () => "B1"), "B1", "other tenant must not see A data");
  assert.equal(await cached(mk("tenantA", { q: 2 }), async () => "A2"), "A2", "other params are a different entry");
  assert.equal(await cached(mk("tenantA", { q: 1 }), async () => "SHOULD-NOT-RUN"), "A1");
});

test("invalidation after CREATE / UPDATE / DELETE rebuilds the list", opts, async () => {
  const spec = { tenant: "t2", name: "plots-list", deps: ["plots"], ttl: 60 };
  const db = [{ id: 1 }];
  const read = () => cached(spec, async () => db.map((r) => ({ ...r })));
  assert.equal((await read()).length, 1);

  db.push({ id: 2 }); // CREATE: database first, then invalidate
  assert.equal((await read()).length, 1, "still the cached (old) list before invalidation");
  await invalidate("t2", resolveInvalidation("POST", "/api/plots", { tenant_schema: "t2" }).entities);
  assert.equal((await read()).length, 2, "fresh after CREATE invalidation");

  db[0].id = 99; // UPDATE
  await invalidate("t2", resolveInvalidation("PUT", "/api/plots/1", { tenant_schema: "t2" }).entities);
  assert.equal((await read())[0].id, 99, "fresh after UPDATE invalidation");

  db.pop(); // DELETE
  await invalidate("t2", resolveInvalidation("DELETE", "/api/plots/2", { tenant_schema: "t2" }).entities);
  assert.equal((await read()).length, 1, "fresh after DELETE invalidation");
});

test("bulk invalidation: one pipeline, only the target tenant is affected", opts, async () => {
  const entities = ["plots", "blocks", "layouts", "partners", "payments", "notifications"];
  const fills = {};
  const read = (t, e) => cached({ tenant: t, name: `n-${e}`, deps: [e], ttl: 60 }, async () => (fills[`${t}.${e}`] = (fills[`${t}.${e}`] || 0) + 1));
  for (const t of ["bulkA", "bulkB"]) for (const e of entities) await read(t, e);
  assert.equal(await invalidate("bulkA", entities), entities.length);
  for (const e of entities) { await read("bulkA", e); await read("bulkB", e); }
  for (const e of entities) {
    assert.equal(fills[`bulkA.${e}`], 2, `bulkA.${e} reloaded`);
    assert.equal(fills[`bulkB.${e}`], 1, `bulkB.${e} untouched`);
  }
});

test("write effects: payments also invalidate plots/partners, layouts also blocks/plots", () => {
  const eff = (m, p) => resolveInvalidation(m, p, { tenant_schema: "x" })?.entities;
  assert.ok(eff("POST", "/api/payments").includes("plots"));
  assert.ok(eff("POST", "/api/payments").includes("partners"));
  assert.ok(eff("DELETE", "/api/layouts/5").includes("blocks"));
  assert.ok(eff("DELETE", "/api/layouts/5").includes("plots"));
  assert.deepEqual(eff("POST", "/api/some/unknown/write"), ["all"], "unknown tenant write clears the tenant");
  assert.equal(eff("GET", "/api/plots"), undefined, "reads never invalidate");
  assert.equal(eff("POST", "/api/ocr/plot-document"), undefined, "OCR has no effect on cached data");
  assert.equal(resolveInvalidation("PUT", "/api/platform/settings", null).tenant, "platform");
  assert.equal(resolveInvalidation("POST", "/api/plots", null), null, "no tenant => nothing to invalidate");
});

test("stampede protection: 300 concurrent requests -> exactly 1 load", opts, async () => {
  resetStats();
  let loads = 0;
  const spec = { tenant: "t3", name: "stampede", ttl: 30 };
  const results = await Promise.all(
    Array.from({ length: 300 }, () => cached(spec, async () => { loads++; await sleep(150); return { v: 1 }; }))
  );
  assert.equal(loads, 1);
  assert.ok(results.every((r) => r.v === 1));
  assert.ok(stats.coalesced >= 299);
});

test("cross-process stampede: 3 separate processes -> exactly 1 load", opts, async () => {
  const counterKey = `fyiqtest:xproc-counter:${Date.now()}`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["test/cache/_xproc_worker.mjs", counterKey], {
      env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`))));
  });
  const outs = await Promise.all([run(), run(), run()]);
  assert.ok(outs.every((o) => o.includes('"ok":true')));
  assert.equal(await raw.get(counterKey), "1", "only one process queried the database");
  await raw.del(counterKey);
});

test("no stale value is re-introduced when a write lands during a slow load", opts, async () => {
  const spec = { tenant: "t4", name: "race", deps: ["plots"], ttl: 60 };
  let dbValue = "v1";
  const slowRead = cached(spec, async () => { const seen = dbValue; await sleep(300); return seen; });
  await sleep(50);
  dbValue = "v2"; // a concurrent write commits...
  await invalidate("t4", ["plots"]); // ...and invalidates while the old read is still running
  assert.equal(await slowRead, "v1", "the in-flight reader legitimately saw the old value");
  assert.equal(await cached(spec, async () => dbValue), "v2", "but the old value was NOT cached for later readers");
});

test("negative caching (cache penetration): a missing record hits the DB once", opts, async () => {
  let calls = 0;
  const spec = { tenant: "t5", name: "missing:123", ttl: 30, cacheNull: true };
  for (let i = 0; i < 20; i++) assert.equal(await cached(spec, async () => { calls++; return null; }), null);
  assert.equal(calls, 1);
});

test("large payloads: round-trip intact and compressed; oversize payloads are skipped", opts, async () => {
  const big = Array.from({ length: 20000 }, (_, i) => ({ id: i, name: `Plot ${i}`, status: "Available", price: i * 1.5 }));
  const spec = { tenant: "t6", name: "big", ttl: 30 };
  await cached(spec, async () => big);
  let reloaded = false;
  const again = await cached(spec, async () => { reloaded = true; return []; });
  assert.equal(reloaded, false);
  assert.deepEqual(again, big);
  const keys = (await raw.keys("fyiqtest:v1:val:t6:big:*")).filter((k) => !k.endsWith(":lock"));
  const stored = await raw.getBuffer(keys[0]);
  assert.equal(stored[0], 1, "payload was gzip-compressed");
  assert.ok(stored.length < JSON.stringify(big).length / 3, "and materially smaller");

  const originalMax = cacheConfig().maxPayloadBytes;
  initCache({ ...process.env, REDIS_MAX_PAYLOAD_BYTES: "2048" });
  resetStats();
  let calls = 0;
  const spec2 = { tenant: "t6", name: "toobig", ttl: 30 };
  await cached(spec2, async () => { calls++; return big; });
  await cached(spec2, async () => { calls++; return big; });
  assert.equal(calls, 2, "over-limit payload is never cached");
  assert.equal(stats.skippedLarge, 2, "each of the two loads was skipped (not stored)");
  initCache(process.env);
  assert.equal(cacheConfig().maxPayloadBytes, originalMax);
});

test("stats expose hit/miss ratio and Redis memory", opts, async () => {
  resetStats();
  const spec = { tenant: "t7", name: "stats", ttl: 30 };
  await cached(spec, async () => 1);
  await cached(spec, async () => 1);
  await cached(spec, async () => 1);
  const s = await getCacheStats();
  assert.equal(s.counters.hits, 2);
  assert.equal(s.counters.misses, 1);
  assert.equal(s.hitRatio, 0.6667);
  assert.ok(s.memory.usedBytes > 0);
  assert.equal(s.connection.ready, 2);
});

test("a corrupt cache entry falls back to the database instead of failing", opts, async () => {
  const spec = { tenant: "t8", name: "corrupt", ttl: 30 };
  await cached(spec, async () => "good");
  const key = (await raw.keys("fyiqtest:v1:val:t8:corrupt:*")).find((k) => !k.endsWith(":lock"));
  await raw.set(key, Buffer.from([9, 9, 9]));
  assert.equal(await cached(spec, async () => "from-db"), "from-db");
});
