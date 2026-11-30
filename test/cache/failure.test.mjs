// Redis-down behaviour. Needs NO Redis: it points the cache at a port nothing listens on.
import test, { after } from "node:test";
import assert from "node:assert/strict";

process.env.REDIS_ENABLED = "true";
process.env.REDIS_HOST = "127.0.0.1";
process.env.REDIS_PORT = "6399"; // nothing listens here
process.env.REDIS_POOL_SIZE = "2";
process.env.REDIS_CONNECT_TIMEOUT_MS = "300";

const { initCache, shutdownCache, cached, getOrLoad, invalidate, stats, cacheEnabled, cacheHealth } =
  await import("../../src/cache/cache.js");
initCache(process.env);
after(() => shutdownCache());

test("Redis down: reads fall back to the database, fast, with no errors thrown", async () => {
  const t0 = Date.now();
  let calls = 0;
  for (let i = 0; i < 25; i++) {
    const v = await cached({ tenant: "t", name: "x", ttl: 30 }, async () => { calls++; return { ok: true }; });
    assert.deepEqual(v, { ok: true });
  }
  assert.equal(calls, 25, "every request used the database");
  assert.ok(Date.now() - t0 < 1000, `25 requests took ${Date.now() - t0}ms (no per-request timeouts)`);
  assert.ok(stats.bypass >= 25);
});

test("Redis down: getOrLoad reports 'loaded' so the route handler still runs", async () => {
  const r = await getOrLoad({ tenant: "t", name: "y", ttl: 30 }, async () => ({ value: 1, store: true }));
  assert.equal(r.source, "loaded");
  assert.equal(r.value, 1);
});

test("Redis down: a loader error is propagated unchanged (not swallowed or masked)", async () => {
  await assert.rejects(
    cached({ tenant: "t", name: "z", ttl: 30 }, async () => { throw new Error("db boom"); }),
    /db boom/
  );
});

test("Redis down: failed invalidation quarantines the cache so stale data cannot return later", async () => {
  assert.equal(cacheEnabled(), true);
  assert.equal(await invalidate("t", ["plots"]), -1, "reports that it could not invalidate");
  assert.equal(cacheEnabled(), false, "cache ignored for longer than any entry can live");
  assert.match(cacheHealth().status, /quarantined/);
});
