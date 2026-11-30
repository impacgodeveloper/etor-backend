// Centralized cache-aside service (Redis).
//
// Rules this module enforces:
//  * The database is the source of truth. Every failure path (Redis down, slow,
//    bad payload) falls back to running the loader, i.e. the database query.
//  * No SCAN/KEYS/FLUSH*. Invalidation is version based: each (tenant, entity)
//    pair has a version token, cache keys embed the tokens of the entities they
//    depend on, and a write replaces the token with a fresh random one. Old
//    entries are simply never read again and age out through their TTL.
//    Tokens are random (never counters), so an evicted/restarted token can never
//    collide with an old entry and resurrect stale data.
//  * A loader that started before a write stores its result under the OLD
//    version, so a concurrent update can't re-introduce stale values.
//  * Keys always start with the tenant, so one tenant can never read another's data.
import zlib from "zlib";
import crypto from "crypto";
import { loadCacheConfig } from "./config.js";
import { initRedis, getClient, redisStatus, closeRedis } from "./redisClient.js";

let cfg = loadCacheConfig();
let quarantineUntil = 0;
let maxTtlSeen = 0;
let memoryTimer = null;
const inflight = new Map();
const VERSION_TTL_SECONDS = 30 * 24 * 3600;

const newStats = () => ({
  hits: 0, misses: 0, bypass: 0, errors: 0, loads: 0, stores: 0,
  coalesced: 0, lockWaits: 0, invalidations: 0, invalidationFailures: 0,
  skippedLarge: 0, nullStores: 0, byName: {},
});
export const stats = newStats();
export const resetStats = () => {
  const fresh = newStats();
  for (const k of Object.keys(stats)) delete stats[k];
  Object.assign(stats, fresh);
};
const nameStats = (name) =>
  (stats.byName[name] ||= { hits: 0, misses: 0, bypass: 0, errors: 0 });

const warned = new Map();
const warnOnce = (key, msg) => {
  if (Date.now() - (warned.get(key) || 0) < 30_000) return;
  warned.set(key, Date.now());
  console.warn(`[cache] ${msg}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const token = () => crypto.randomBytes(8).toString("hex");
const safe = (s) => String(s ?? "").replace(/[^a-zA-Z0-9_-]/g, "_");
const prefix = () => `${cfg.keyPrefix}:v${cfg.cacheVersion}`;
const verKey = (tenant, entity) => `${prefix()}:ver:${safe(tenant)}:${safe(entity)}`;

const stable = (v) =>
  JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.keys(val).sort().reduce((o, k) => ((o[k] = val[k]), o), {})
      : val
  );
const hashParams = (params) =>
  crypto.createHash("sha1").update(stable(params ?? null)).digest("hex").slice(0, 16);

const jitter = (ttl) => Math.max(1, Math.round(ttl * (1 + (Math.random() * 2 - 1) * cfg.ttlJitter)));

// ---- serialization --------------------------------------------------------
// First byte: 0 = raw JSON, 1 = gzip(JSON), 2 = cached "not found".
const NULL_MARKER = Buffer.from([2]);
const encode = (value) => {
  const json = Buffer.from(JSON.stringify(value));
  if (json.length >= cfg.compressMinBytes) {
    const gz = zlib.gzipSync(json, { level: 1 });
    if (gz.length < json.length * 0.9) return Buffer.concat([Buffer.from([1]), gz]);
  }
  return Buffer.concat([Buffer.from([0]), json]);
};
const decode = (buf) => {
  switch (buf[0]) {
    case 0: return JSON.parse(buf.subarray(1).toString());
    case 1: return JSON.parse(zlib.gunzipSync(buf.subarray(1)).toString());
    case 2: return null;
    default: throw new Error("unknown cache payload format");
  }
};

// ---- lifecycle ------------------------------------------------------------
export const initCache = (env = process.env) => {
  cfg = loadCacheConfig(env);
  initRedis(cfg);
  if (cfg.enabled && !memoryTimer) {
    memoryTimer = setInterval(checkMemory, 60_000);
    memoryTimer.unref?.();
  }
  return cfg;
};
export const shutdownCache = async () => {
  if (memoryTimer) clearInterval(memoryTimer);
  memoryTimer = null;
  await closeRedis();
};
export const cacheConfig = () => cfg;
export const cacheEnabled = () => cfg.enabled && Date.now() >= quarantineUntil;

// When an invalidation could not reach Redis, entries written before the outage
// may survive and be served again after Redis comes back. Ignore the cache for
// longer than any entry can live so nothing stale can be returned.
const quarantine = () => {
  const seconds = Math.max(cfg.defaultTtl, maxTtlSeen) * (1 + cfg.ttlJitter);
  quarantineUntil = Date.now() + seconds * 1000;
  warnOnce("quarantine", `invalidation failed; bypassing cache for ${Math.ceil(seconds)}s`);
};

// ---- versions & keys ------------------------------------------------------
const getVersions = async (client, tenant, deps) => {
  const keys = ["all", ...deps].map((d) => verKey(tenant, d));
  const vals = await client.mget(keys);
  const missing = [];
  vals.forEach((v, i) => { if (v === null) missing.push(i); });
  if (missing.length) {
    const p = client.pipeline();
    for (const i of missing) {
      p.set(keys[i], token(), "EX", VERSION_TTL_SECONDS, "NX");
      p.get(keys[i]);
    }
    const res = await p.exec();
    missing.forEach((idx, j) => {
      const [err, value] = res[j * 2 + 1];
      if (err) throw err;
      vals[idx] = value;
    });
  }
  return vals;
};
const valueKey = (tenant, name, versions, params) =>
  `${prefix()}:val:${safe(tenant)}:${safe(name)}:${versions.join(".")}:${hashParams(params)}`;

// ---- core -----------------------------------------------------------------
const storeValue = async (client, key, value, spec) => {
  try {
    let buf;
    let ttl = spec.ttl ?? cfg.defaultTtl;
    if (value === null || value === undefined) {
      if (!spec.cacheNull) return;
      buf = NULL_MARKER;
      ttl = spec.nullTtl ?? cfg.nullTtl;
      stats.nullStores++;
    } else {
      buf = encode(value);
    }
    if (buf.length > cfg.maxPayloadBytes) { stats.skippedLarge++; return; }
    maxTtlSeen = Math.max(maxTtlSeen, ttl);
    await client.set(key, buf, "EX", jitter(ttl));
    stats.stores++;
  } catch (err) {
    stats.errors++;
    warnOnce("store", `store failed: ${err.message}`);
  }
};

const releaseLock = (client, lockKey, tok) =>
  client
    .eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end", 1, lockKey, tok)
    .catch(() => {});

const loadAndStore = async (client, key, spec, loader) => {
  const lockKey = `${key}:lock`;
  const tok = token();
  let locked = false;
  try { locked = (await client.set(lockKey, tok, "PX", cfg.lockTtlMs, "NX")) === "OK"; } catch { /* run unlocked */ }

  if (!locked && cfg.lockWaitMs > 0) {
    // Another process is loading this key: wait briefly for its result.
    const deadline = Date.now() + cfg.lockWaitMs;
    while (Date.now() < deadline) {
      await sleep(40);
      try {
        const buf = await client.getBuffer(key);
        if (buf) { stats.hits++; stats.lockWaits++; return { value: decode(buf), store: false, source: "hit" }; }
      } catch { break; }
    }
  }
  try {
    const result = await loader();
    stats.loads++;
    if (result.store) await storeValue(client, key, result.value, spec);
    return { ...result, source: "loaded" };
  } finally {
    if (locked) releaseLock(client, lockKey, tok);
  }
};

// getOrLoad(spec, loader) -> { value, source }
//   spec   { tenant, name, deps?, params?, ttl?, cacheNull?, nullTtl? }
//   loader async () => ({ value, store })   (store=false => don't cache this result)
//   source "hit" | "coalesced" | "loaded" | "coalesced-uncacheable"
// source "loaded" means THIS call ran the loader (database was queried).
export const getOrLoad = async (spec, loader) => {
  const { tenant = "global", name, deps = [], params } = spec;
  const ns = nameStats(name);
  const runLoader = async () => ({ ...(await loader()), source: "loaded" });

  if (!cacheEnabled()) { stats.bypass++; ns.bypass++; return runLoader(); }
  const client = getClient();
  if (!client) { stats.bypass++; ns.bypass++; return runLoader(); }

  let key;
  try {
    const versions = await getVersions(client, tenant, deps);
    key = valueKey(tenant, name, versions, params);
    const buf = await client.getBuffer(key);
    if (buf) {
      stats.hits++; ns.hits++;
      return { value: decode(buf), source: "hit", store: false };
    }
  } catch (err) {
    stats.errors++; ns.errors++;
    warnOnce("read", `read failed, using database: ${err.message}`);
    return runLoader();
  }

  stats.misses++; ns.misses++;
  const existing = inflight.get(key);
  if (existing) {
    // Stampede protection (in this process): share the single in-flight load.
    stats.coalesced++;
    const r = await existing;
    return r.source === "hit" || r.store
      ? { value: r.value, store: false, source: "coalesced" }
      : { value: r.value, store: false, source: "coalesced-uncacheable" };
  }
  const promise = loadAndStore(client, key, spec, loader);
  inflight.set(key, promise);
  try { return await promise; } finally { inflight.delete(key); }
};

// Convenience wrapper: cached(spec, () => queryTheDatabase()).
export const cached = async (spec, loader) => {
  const { value } = await getOrLoad(spec, async () => ({ value: await loader(), store: true }));
  return value;
};

// Bump the version of the given entities for a tenant: one SET each, in a single
// pipeline (also covers bulk operations: pass every touched entity at once).
// Returns the number invalidated, or -1 if Redis could not be reached.
export const invalidate = async (tenant, entities) => {
  const list = [...new Set(entities)].filter(Boolean);
  if (!list.length || !cfg.enabled) return 0;
  const client = getClient();
  if (!client) { stats.invalidationFailures++; quarantine(); return -1; }
  try {
    const p = client.pipeline();
    for (const e of list) p.set(verKey(tenant, e), token(), "EX", VERSION_TTL_SECONDS);
    const res = await p.exec();
    const failed = res.find(([err]) => err);
    if (failed) throw failed[0];
    stats.invalidations += list.length;
    return list.length;
  } catch (err) {
    stats.invalidationFailures++;
    warnOnce("invalidate", `invalidation failed: ${err.message}`);
    quarantine();
    return -1;
  }
};
export const invalidateTenant = (tenant) => invalidate(tenant, ["all"]);

// ---- monitoring -----------------------------------------------------------
const parseInfo = (text) =>
  Object.fromEntries(
    text.split(/\r?\n/).filter((l) => l && !l.startsWith("#")).map((l) => l.split(/:(.*)/s).slice(0, 2))
  );

export const redisMemory = async () => {
  const client = getClient();
  if (!client) return null;
  try {
    const [mem, st, ks] = await Promise.all([client.info("memory"), client.info("stats"), client.info("keyspace")]);
    const m = parseInfo(mem), s = parseInfo(st);
    const used = Number(m.used_memory), max = Number(m.maxmemory);
    return {
      usedBytes: used, usedHuman: m.used_memory_human, peakBytes: Number(m.used_memory_peak),
      maxBytes: max, usedRatio: max > 0 ? used / max : null,
      fragmentationRatio: Number(m.mem_fragmentation_ratio),
      evictedKeys: Number(s.evicted_keys), expiredKeys: Number(s.expired_keys),
      keyspaceHits: Number(s.keyspace_hits), keyspaceMisses: Number(s.keyspace_misses),
      keyspace: ks.replace(/#.*\r?\n/, "").trim(),
    };
  } catch (err) {
    return { error: err.message };
  }
};

async function checkMemory() {
  const m = await redisMemory();
  if (m?.usedRatio != null && m.usedRatio >= cfg.memoryWarnRatio) {
    warnOnce("memory", `Redis memory at ${(m.usedRatio * 100).toFixed(0)}% of maxmemory (${m.usedHuman}); keys will be evicted`);
  }
}

export const getCacheStats = async () => {
  const lookups = stats.hits + stats.misses;
  return {
    enabled: cfg.enabled,
    active: cacheEnabled(),
    quarantinedUntil: quarantineUntil > Date.now() ? new Date(quarantineUntil).toISOString() : null,
    connection: redisStatus(),
    counters: { ...stats },
    hitRatio: lookups ? Number((stats.hits / lookups).toFixed(4)) : null,
    memory: await redisMemory(),
  };
};
export const cacheHealth = () => ({
  enabled: cfg.enabled,
  status: !cfg.enabled ? "disabled" : cacheEnabled() ? (getClient() ? "ok" : "down (using database)") : "quarantined (using database)",
});
