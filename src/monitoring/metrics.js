// In-process performance monitoring. No new service, no new dependency, no per-request I/O.
//
//  * HTTP: per route pattern (e.g. "GET /api/plots/:id", never the real URL, so ids/tokens/search terms are never
//    recorded) request count, error counts, p50/p95/p99 latency, average response size.
//  * Database: per table+operation query count, total/avg/max ms, slow-query counter (SQL text and parameters are
//    never stored), plus live connection-pool utilisation.
//  * Slow requests / queries are logged as ONE line with route pattern, status and duration only.
//
// Latency percentiles come from fixed log-spaced buckets (constant memory regardless of traffic).
// Counters live in this process and reset on restart; they are read through GET /api/platform/metrics
// (platform administrators only).
const BUCKETS_MS = [1, 2, 5, 10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000, 30000];

const envNum = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 0 ? n : dflt; };
export const metricsConfig = () => ({
  enabled: process.env.METRICS_ENABLED !== "false",
  slowRequestMs: envNum("SLOW_REQUEST_MS", 1000),
  slowQueryMs: envNum("SLOW_QUERY_MS", 500),
  maxRoutes: 500,
});

const newHist = () => ({ counts: new Array(BUCKETS_MS.length + 1).fill(0), n: 0, sum: 0, max: 0 });
const observe = (h, ms) => {
  let i = 0; while (i < BUCKETS_MS.length && ms > BUCKETS_MS[i]) i++;
  h.counts[i]++; h.n++; h.sum += ms; if (ms > h.max) h.max = ms;
};
// upper bound of the bucket that contains the p-th percentile (conservative, never under-reports)
const quantile = (h, p) => {
  if (!h.n) return 0;
  const target = Math.ceil((p / 100) * h.n); let seen = 0;
  for (let i = 0; i < h.counts.length; i++) { seen += h.counts[i]; if (seen >= target) return i < BUCKETS_MS.length ? BUCKETS_MS[i] : h.max; }
  return h.max;
};
const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

const startedAt = Date.now();
const routes = new Map(); // "GET /api/plots/:id" -> stats
const queries = new Map(); // "SELECT plots" -> stats
const totals = { requests: 0, errors5xx: 0, errors4xx: 0, slowRequests: 0, slowQueries: 0, queryErrors: 0 };

const routeKey = (req) => {
  const pattern = req.route?.path ? `${req.baseUrl || ""}${typeof req.route.path === "string" ? req.route.path : "(pattern)"}` : "(no matching route)";
  return `${req.method} ${pattern}`;
};

// Express middleware: mount early (before the routes) so it times the whole request.
export const requestMetrics = (log = console) => (req, res, next) => {
  const cfg = metricsConfig();
  if (!cfg.enabled) return next();
  const t0 = process.hrtime.bigint();
  res.once("finish", () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const key = routeKey(req);
    let s = routes.get(key);
    if (!s) {
      if (routes.size >= cfg.maxRoutes) return; // bounded memory even if something produces endless distinct routes
      s = { hist: newHist(), count: 0, e4: 0, e5: 0, bytes: 0, cacheHits: 0 };
      routes.set(key, s);
    }
    s.count++; totals.requests++;
    observe(s.hist, ms);
    if (res.statusCode >= 500) { s.e5++; totals.errors5xx++; } else if (res.statusCode >= 400) { s.e4++; totals.errors4xx++; }
    s.bytes += Number(res.getHeader("content-length")) || 0;
    if (cfg.slowRequestMs > 0 && ms >= cfg.slowRequestMs) {
      totals.slowRequests++;
      log.warn?.(`[perf] slow request ${key} -> ${res.statusCode} in ${Math.round(ms)} ms`);
    }
  });
  next();
};

// Called by the query builder around every query it runs. `op` is SELECT/INSERT/UPDATE/UPSERT/DELETE.
export const recordQuery = ({ op, table, ms, error, log = console }) => {
  const cfg = metricsConfig();
  if (!cfg.enabled) return;
  const key = `${op} ${table}`;
  let s = queries.get(key);
  if (!s) { if (queries.size >= 300) return; s = { hist: newHist(), count: 0, errors: 0, slow: 0 }; queries.set(key, s); }
  s.count++; observe(s.hist, ms);
  if (error) { s.errors++; totals.queryErrors++; }
  if (cfg.slowQueryMs > 0 && ms >= cfg.slowQueryMs) { s.slow++; totals.slowQueries++; log.warn?.(`[perf] slow query ${key} took ${Math.round(ms)} ms`); }
};

const summarise = (h) => ({ p50: quantile(h, 50), p95: quantile(h, 95), p99: quantile(h, 99), avg: h.n ? round(h.sum / h.n) : 0, max: round(h.max) });

export const metricsSnapshot = ({ pool } = {}) => {
  const cfg = metricsConfig();
  const route = [...routes.entries()].map(([k, s]) => ({
    route: k, requests: s.count, errors5xx: s.e5, errors4xx: s.e4, errorRate: s.count ? round((s.e5 / s.count) * 100, 2) : 0,
    avgKb: s.count ? round(s.bytes / s.count / 1024) : 0, ...summarise(s.hist),
  }));
  const query = [...queries.entries()].map(([k, s]) => ({ query: k, count: s.count, errors: s.errors, slow: s.slow, ...summarise(s.hist) }));
  return {
    since: new Date(startedAt).toISOString(), uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    thresholds: { slowRequestMs: cfg.slowRequestMs, slowQueryMs: cfg.slowQueryMs }, totals: { ...totals },
    pool: pool ? { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: pool.options?.max ?? null } : null,
    slowestRoutes: [...route].sort((a, b) => b.p95 - a.p95).slice(0, 15),
    busiestRoutes: [...route].sort((a, b) => b.requests - a.requests).slice(0, 15),
    erroringRoutes: route.filter((r) => r.errors5xx > 0).sort((a, b) => b.errors5xx - a.errors5xx).slice(0, 15),
    slowestQueries: [...query].sort((a, b) => b.p95 - a.p95).slice(0, 15),
    mostFrequentQueries: [...query].sort((a, b) => b.count - a.count).slice(0, 15),
  };
};

export const resetMetrics = () => { routes.clear(); queries.clear(); for (const k of Object.keys(totals)) totals[k] = 0; };
