# Redis cache – architecture, operations, and production plan

Status: **implemented and tested locally only (29 automated tests pass against a real local Redis; see REDIS_BENCHMARK.md). Nothing here has been deployed to production.**

## 1. What was analysed

- Stack: Node.js (ESM) + Express 4, PostgreSQL via `pg` (pool of 10), schema-per-tenant (`req.tenantSchema`).
- Tenant isolation is by schema; auth middleware (`authStaff` / `authPartner` / `authenticatePlatform`) runs before every handler.
- `src/realtime/events.js` already maps every write path to an entity; the cache reuses that table (`matchEntity`).
- Heavy / repeated reads that were chosen for caching (everything else is deliberately NOT cached):

| Endpoint | Why | TTL | Depends on |
|---|---|---|---|
| `GET /api/dashboard/stats` | 5 queries + full scans of `plots`/`payments`, aggregated in JS | 60s | layouts, blocks, plots, partners, payments |
| `GET /api/plots` | largest list (returns every row) | 120s | plots, blocks, layouts |
| `GET /api/layouts`, `/api/blocks` | master / dropdown data | 300s | layouts (+blocks) |
| `GET /api/partners` | list | 120s | partners, plots, payments |
| `GET /api/partner/dashboard` | per-partner aggregate | 60s | plots, payments, notifications, cows, partners |
| `GET /api/cows/dfms/list` | external HTTP call to DFMS, identical for all tenants | 60s | (TTL only; only successful answers cached) |
| `GET /api/platform/dashboard` | scans all tenants | 30s | tenants |
| `GET /api/platform/settings`, `/roles` | platform master data | 300s | platform_settings |

Never cached: auth/login/token endpoints, `/me`, anything per-request-secret, writes, file/upload/OCR routes, single-record reads.

## 2. Design

- `src/cache/config.js` – all settings from env (`REDIS_*`), nothing hardcoded.
- `src/cache/redisClient.js` – connection manager: small round-robin pool, reconnect with capped backoff, **fail-fast** (offline queue off, 300 ms command timeout) so a dead Redis never slows the API.
- `src/cache/cache.js` – cache-aside service: `cached()`, `getOrLoad()`, `invalidate()`, metrics, memory monitoring.
- `src/cache/routeCache.js` – `cacheRoute()` (per-route GET cache, placed **after** auth so permission checks always run) and `cacheInvalidation` (writes).
- Keys: `fyiq:v<CACHE_VERSION>:val:<tenant>:<name>:<dep versions>:<hash(path+query[+user])>`. The tenant is always in the key.
- **Invalidation is version based, never a scan.** Each `(tenant, entity)` has a random version token. Keys embed the tokens of the entities they depend on; a write replaces the token (one pipelined `SET`, which also covers bulk operations). Old entries are never read again and expire by TTL. No `KEYS`, `SCAN`, `FLUSHALL`, `FLUSHDB`.
- Consistency: invalidation runs **after the handler finished (database already written) and before the response is flushed**, so a client can never get "success" and then read stale data. A loader that started before a write stores under the old version, so concurrent updates cannot re-introduce stale values. Tokens are random (not counters), so an evicted token cannot collide with an old entry.
- Redis failure: every error path runs the database query. If a write cannot invalidate (Redis down), the cache is ignored for longer than any entry can live ("quarantine"), so no stale value can come back after recovery.
- Performance features: hit/miss counters (global and per endpoint), single-flight + Redis lock stampede protection, TTL jitter, gzip for large payloads (only when >10% smaller), 5 MB payload cap, negative caching (`cacheNull`) for missing records, versioned key namespace.
- Writes and their side effects: see `WRITE_EFFECTS` in `routeCache.js` (e.g. a payment also invalidates plots, partners, notifications). Unknown tenant writes invalidate the whole tenant. Over-invalidation only costs a miss.

Known limits (by design):
- Changes made **outside the API** (manual SQL, cron jobs) are not seen until the TTL expires (max 300 s; 30 s for platform dashboard). Keep that in mind after bulk data fixes: bump `REDIS_CACHE_VERSION` or wait.
- Cached list endpoints return all rows. For very large tenants use the optional `?page=&limit=` on `GET /api/plots` (added; unchanged behaviour without `limit`).
- Database indexes were **not** changed. Recommended for large tenants (needs a migration and your approval): `plots(created_at DESC)`, `plots(layout_id)`, `plots(assigned_user_id)`, `payments(user_id)`, `notifications(partner_id, is_read)`.

## 3. Local setup (Windows, no admin needed)

```
# Redis 5.0.14.1 for Windows (portable zip) was downloaded to C:\Users\impac\redis-local\bin
C:\Users\impac\redis-local\bin\redis-server.exe C:\Users\impac\redis-local\redis-local.conf
```
`redis-local.conf`: bind 127.0.0.1, port 6379, `maxmemory 256mb`, `allkeys-lru`, no persistence.
The backend reads `REDIS_*` from `.env` (see `.env.example`). With `REDIS_ENABLED=false` or Redis down, the API uses the database only.

## 4. Monitoring

- API: `GET /api/platform/cache/stats` (platform admin token) → hit ratio, per-endpoint hits/misses, errors, bypasses, stampede coalescing, invalidations, Redis memory/evictions.
- `GET /api/health` → `cache.status`: `ok`, `down (using database)`, `quarantined (using database)`, `disabled`.
- Response header `X-Cache: HIT | MISS | HIT-COALESCED` on cached routes.
- redis-cli: `redis-cli info memory`, `redis-cli info stats` (watch `evicted_keys`, `keyspace_hits/misses`), `redis-cli --latency`, `redis-cli dbsize`, `redis-cli monitor` (dev only).
- The server logs a warning when Redis memory exceeds `REDIS_MEMORY_WARN_RATIO` (default 80 %) of `maxmemory`.

## 5. Tests

`npm run test:cache` (needs Redis on 127.0.0.1:6379; uses DB 15 and its own key prefix; Redis-dependent tests skip when it is unreachable). Covers connectivity, create/read, expiry, tenant isolation, CREATE/UPDATE/DELETE and bulk invalidation, 300-way concurrent stampede, cross-process stampede, stale-write race, negative caching, large/compressed/oversize payloads, corrupt entries, Redis-down fallback, HTTP MISS/HIT, error responses not cached, user scoping.

## 6. Future production deployment (NOT done – requires your approval)

1. Provision managed or dedicated Redis 6.2+/7 (not the Windows 5.x build), private network only, TLS and `requirepass`/ACL user for the app, `maxmemory` sized for the working set, `maxmemory-policy allkeys-lru`, persistence off (it is a cache).
2. Set production env: `REDIS_ENABLED=true`, host/port/password/DB, `REDIS_KEY_PREFIX` distinct per environment (never share a Redis between test and production).
3. Roll out with `REDIS_ENABLED=false` first, deploy code, then enable per instance; watch `/api/platform/cache/stats` and error logs. Rollback = set `REDIS_ENABLED=false` and restart (no data migration involved).
4. Add alerts: Redis memory > 80 %, evictions rising, hit ratio < 50 %, `cache.status != ok`.
5. Multiple app instances share one Redis safely (versioned invalidation and the Redis lock are cross-process).
