// Redis cache configuration. Everything comes from environment variables so no
// credentials or hosts are hardcoded. Read lazily (at init time) so dotenv and
// tests can set the environment before the cache starts.

const bool = (v, d) => (v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, d, { min = 0 } = {}) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= min ? n : d;
};

export const loadCacheConfig = (env = process.env) => {
  const maxConnections = int(env.REDIS_MAX_CONNECTIONS, 50, { min: 1 });
  return {
    enabled: bool(env.REDIS_ENABLED, false),
    host: env.REDIS_HOST || "127.0.0.1",
    port: int(env.REDIS_PORT, 6379, { min: 1 }),
    password: env.REDIS_PASSWORD || "",
    db: int(env.REDIS_DB, 0),
    // Seconds. Used when a call site does not pass its own TTL.
    defaultTtl: int(env.REDIS_DEFAULT_TTL, 300, { min: 1 }),
    // Upper bound on connections; the active pool is REDIS_POOL_SIZE (<= max).
    maxConnections,
    poolSize: Math.min(int(env.REDIS_POOL_SIZE, 4, { min: 1 }), maxConnections),
    keyPrefix: env.REDIS_KEY_PREFIX || "fyiq",
    // Bump to orphan every existing cache entry (e.g. after a response-shape change).
    cacheVersion: env.REDIS_CACHE_VERSION || "1",
    connectTimeoutMs: int(env.REDIS_CONNECT_TIMEOUT_MS, 2000, { min: 100 }),
    commandTimeoutMs: int(env.REDIS_COMMAND_TIMEOUT_MS, 300, { min: 20 }),
    // Never cache payloads larger than this (bytes, after serialization).
    maxPayloadBytes: int(env.REDIS_MAX_PAYLOAD_BYTES, 5 * 1024 * 1024, { min: 1024 }),
    // gzip payloads at least this large, and only when it actually shrinks them.
    compressMinBytes: int(env.REDIS_COMPRESS_MIN_BYTES, 2048, { min: 256 }),
    // +/- fraction applied to every TTL so keys written together don't expire together.
    ttlJitter: Math.min(Math.max(Number(env.REDIS_TTL_JITTER ?? 0.1), 0), 0.5),
    // Cross-process "someone is already loading this key" lock.
    lockTtlMs: int(env.REDIS_LOCK_TTL_MS, 10000, { min: 500 }),
    lockWaitMs: int(env.REDIS_LOCK_WAIT_MS, 1500, { min: 0 }),
    // Short TTL for "not found" markers (cache-penetration protection).
    nullTtl: int(env.REDIS_NULL_TTL, 30, { min: 1 }),
    // Warn when Redis memory passes this fraction of maxmemory.
    memoryWarnRatio: Math.min(Math.max(Number(env.REDIS_MEMORY_WARN_RATIO ?? 0.8), 0.1), 1),
  };
};
