// One reusable Redis connection manager.
//  - a small round-robin pool of ioredis connections (each one already pipelines
//    and multiplexes; several avoid one slow/large reply blocking the rest)
//  - automatic reconnection with capped backoff
//  - fail-fast: the offline queue is disabled, so when Redis is down every
//    command rejects immediately and callers fall back to the database instead
//    of hanging.
import Redis from "ioredis";

let clients = [];
let cursor = 0;
let config = null;
const lastLog = new Map();

// Log each distinct problem at most once every 30s so an outage can't flood logs.
const logOnce = (key, msg) => {
  const now = Date.now();
  if (now - (lastLog.get(key) || 0) < 30_000) return;
  lastLog.set(key, now);
  console.warn(`[redis] ${msg}`);
};

export const initRedis = (cfg) => {
  config = cfg;
  if (!cfg.enabled || clients.length) return;
  for (let i = 0; i < cfg.poolSize; i++) {
    const client = new Redis({
      host: cfg.host,
      port: cfg.port,
      password: cfg.password || undefined,
      db: cfg.db,
      connectionName: `fyiq-cache-${i}`,
      connectTimeout: cfg.connectTimeoutMs,
      commandTimeout: cfg.commandTimeoutMs,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      keepAlive: 10_000,
      retryStrategy: (attempt) => Math.min(attempt * 200, 5000),
    });
    client.on("error", (err) => logOnce(`err:${err.code || err.message}`, `connection error: ${err.message}`));
    client.on("ready", () => logOnce(`ready:${i}`, `connection ${i + 1}/${cfg.poolSize} ready (${cfg.host}:${cfg.port}, db ${cfg.db})`));
    client.on("end", () => logOnce(`end:${i}`, `connection ${i + 1} closed`));
    clients.push(client);
  }
};

// A ready connection, or null when Redis is unavailable (callers then bypass the cache).
export const getClient = () => {
  for (let i = 0; i < clients.length; i++) {
    const c = clients[cursor++ % clients.length];
    if (c.status === "ready") return c;
  }
  return null;
};

export const redisStatus = () => ({
  enabled: Boolean(config?.enabled),
  poolSize: clients.length,
  ready: clients.filter((c) => c.status === "ready").length,
  states: clients.map((c) => c.status),
});

export const closeRedis = async () => {
  const toClose = clients;
  clients = [];
  await Promise.all(toClose.map((c) => c.quit().catch(() => c.disconnect())));
};
