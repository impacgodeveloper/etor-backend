// Child process used by the cross-process stampede test. Each worker asks for the
// same key; the loader is slow and bumps a shared counter in Redis so the parent
// can assert that only ONE process actually hit the "database".
import Redis from "ioredis";
import { initCache, cached, shutdownCache } from "../../src/cache/cache.js";

initCache({ ...process.env, REDIS_ENABLED: "true", REDIS_POOL_SIZE: "1" });
const counter = new Redis({
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: Number(process.env.REDIS_PORT || 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  db: Number(process.env.REDIS_DB || 0),
});
await new Promise((r) => setTimeout(r, 400)); // let the cache pool connect

const value = await cached({ tenant: "xproc", name: "slow", ttl: 30 }, async () => {
  await counter.incr(process.argv[2]);
  await new Promise((r) => setTimeout(r, 600));
  return { loadedBy: process.pid };
});
console.log(JSON.stringify({ ok: Boolean(value?.loadedBy) }));
await counter.quit();
await shutdownCache();
