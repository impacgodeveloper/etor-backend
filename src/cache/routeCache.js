// Express glue for the cache.
//
//   cacheRoute(opts)      place AFTER the auth middleware on a GET route. Auth
//                         and employee-permission checks therefore always run
//                         first; only the (expensive) handler is skipped on a hit.
//   cacheInvalidation     app-wide; after a successful write has finished in the
//                         database and just BEFORE the response is flushed, bumps
//                         the versions of the entities the request changed. The
//                         client can therefore never receive "write succeeded"
//                         and then read stale cached data.
import { getOrLoad, invalidate, cacheEnabled, cacheConfig } from "./cache.js";
import { matchEntity } from "../realtime/events.js";

// ---- which entities a write touches -------------------------------------
// Reads declare the entities they depend on (`deps`). A write bumps its own
// entity plus any others its code path is known to modify as a side effect.
// Over-invalidating is safe (just a cache miss); under-invalidating is not.
const WRITE_EFFECTS = {
  layouts: ["blocks", "plots"],
  blocks: ["plots"],
  plots: ["partners", "notifications"],
  partners: ["plots", "payments", "cows", "notifications"],
  payments: ["plots", "partners", "notifications"],
  documents: ["notifications"],
  cows: ["notifications"],
  visits: ["notifications"],
  transfers: ["plots", "partners", "notifications"],
  support: ["notifications"],
};
// Writes that never change cached data.
const NO_EFFECT = [/^\/api\/ocr\//];

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const resolveInvalidation = (method, path, user) => {
  if (!MUTATING.has(method)) return null;
  if (NO_EFFECT.some((re) => re.test(path))) return null;

  if (path === "/api/auth/register") return { tenant: "platform", entities: ["tenants"] };
  if (path.startsWith("/api/platform/")) {
    if (/^\/api\/platform\/(settings|roles|notification-settings)/.test(path)) {
      return { tenant: "platform", entities: ["platform_settings", "tenants"] };
    }
    return { tenant: "platform", entities: ["tenants"] };
  }
  const tenant = user?.tenant_schema;
  if (!tenant) return null;
  const entity = matchEntity(path);
  // Unknown write inside a tenant: invalidate everything for that tenant.
  if (!entity) return { tenant, entities: ["all"] };
  return { tenant, entities: [entity, ...(WRITE_EFFECTS[entity] || [])] };
};

export const cacheInvalidation = (req, res, next) => {
  if (!MUTATING.has(req.method) || !cacheConfig().enabled) return next();

  const originalEnd = res.end;
  let handled = false;
  res.end = function patchedEnd(...args) {
    if (handled) return originalEnd.apply(this, args);
    handled = true;
    const path = req.originalUrl.split("?")[0];
    // Also runs when the request failed: a handler may have written before it
    // errored, and a spurious bump only costs one cache miss.
    const target = resolveInvalidation(req.method, path, req.user);
    const done = () => originalEnd.apply(this, args);
    if (!target) { done(); return this; }
    invalidate(target.tenant, target.entities).catch(() => {}).finally(done);
    return this;
  };
  next();
};

// ---- GET caching -----------------------------------------------------------
const sortedQuery = (query) =>
  Object.keys(query || {}).sort().map((k) => [k, query[k]]);

const defaultShouldStore = (status, body) => status === 200 && body?.success !== false;

// opts:
//   name    cache entry name (also the per-endpoint metrics key)
//   deps    entities whose writes must invalidate this response
//   ttl     seconds
//   scope   "tenant" (default) | "user" (also keyed by user id) | "platform" | "global"
//   shouldStore(status, body)  extra guard on what may be cached
export const cacheRoute = ({ name, deps = [], ttl, scope = "tenant", shouldStore = defaultShouldStore }) =>
  (req, res, next) => {
    if (req.method !== "GET" || !cacheEnabled()) return next();
    // Dev/benchmark escape hatch; ignored in production.
    if (process.env.NODE_ENV !== "production" && req.headers["x-cache-bypass"]) return next();

    let tenant;
    if (scope === "platform") tenant = "platform";
    else if (scope === "global") tenant = "global";
    else tenant = req.user?.tenant_schema;
    if (!tenant) return next();

    const params = {
      p: req.path,
      q: sortedQuery(req.query),
      u: scope === "user" ? String(req.user?.id ?? "") : undefined,
    };
    if (scope === "user" && !params.u) return next();

    const loader = () =>
      new Promise((resolve) => {
        const originalJson = res.json.bind(res);
        res.json = (body) => {
          res.json = originalJson;
          res.setHeader("X-Cache", "MISS");
          const status = res.statusCode;
          const out = originalJson(body);
          resolve({ value: { status, body }, store: shouldStore(status, body) });
          return out;
        };
        // If the client goes away (or a handler never calls res.json) don't hang waiters.
        res.once("close", () => resolve({ value: null, store: false }));
        next();
      });

    getOrLoad({ tenant, name, deps, params, ttl }, loader)
      .then((result) => {
        switch (result.source) {
          case "loaded":
            return; // this request ran the handler and already responded
          case "hit":
          case "coalesced":
            res.setHeader("X-Cache", result.source === "hit" ? "HIT" : "HIT-COALESCED");
            return res.status(result.value.status).json(result.value.body);
          default: // coalesced-uncacheable: leader failed or wasn't cacheable; run the handler ourselves
            return next();
        }
      })
      .catch(next);
  };
