# Redis cache – measured benchmark (local)

Measured on 2026-11-27. Same backend code started twice against the **test** database (`farmyieldiq_test`, remote PostgreSQL 16 at the office server): port 5101 with `REDIS_ENABLED=false`, port 5102 with `REDIS_ENABLED=true`, local Redis 5.0.14.1. A temporary tenant was seeded with 1,000 / 10,000 / 100,000 plots (plus 500 partners and N/2 payments), then deleted. Load: 10 concurrent clients, 200 / 100 / 30 requests per scenario (fewer for the large sizes because the uncached path is slow). Latency is measured at the client, so it includes the real network round trip to the remote database in the "OFF" runs.

How to read the columns
- **DB transactions** = change in `pg_stat_database` commits+rollbacks during the run (each query is one auto-commit transaction), so it approximates the number of database queries, including the auth/tenant checks that run on every request. It also counts any other activity on the test database, which was idle.
- **Node CPU** = CPU time used by the backend process during the run (not the database).
- **Cache hits** = responses carrying `X-Cache: HIT` out of total.
- **Not measured:** database server CPU. The database is on a remote server I have no access to, so DB load is shown through query counts instead.
- Results are from one run on one machine and will vary; the shape (orders of magnitude) is what matters.

## Results

| Records | Endpoint | Mode | Cold 1st req (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Req/s | Cache hits | DB transactions | Node CPU (ms) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | dashboard stats (aggregates) | cache OFF | 135.1 | 388.4 | 419.3 | 510.1 | 25.3 | 0/200 | 1898 | 1813 |
| 1,000 | dashboard stats (aggregates) | cache ON | 152.5 | 7 | 10.9 | 13.8 | 1335.5 | 200/200 | 0 | 156 |
| 1,000 | plots page 1 (limit=100) | cache OFF | 84.9 | 87.2 | 112.1 | 138.1 | 110.2 | 0/200 | 385 | 688 |
| 1,000 | plots page 1 (limit=100) | cache ON | 106.1 | 10.9 | 14.7 | 16.3 | 897 | 200/200 | 0 | 250 |
| 1,000 | partners list (500 rows) | cache OFF | 157.5 | 91.2 | 151.6 | 177 | 99.3 | 0/200 | 372 | 1000 |
| 1,000 | partners list (500 rows) | cache ON | 104.7 | 16.9 | 23.5 | 28.7 | 577.2 | 200/200 | 0 | 453 |
| 1,000 | layouts (master data) | cache OFF | 89.7 | 78.6 | 89.6 | 92.8 | 123.8 | 0/200 | 444 | 547 |
| 1,000 | layouts (master data) | cache ON | 95.7 | 5.6 | 8.7 | 9.8 | 1702.9 | 200/200 | 0 | 141 |
| 1,000 | plots FULL list | cache OFF | 152.5 | 114.7 | 271.4 | 373.4 | 75.1 | 0/200 | 473 | 1688 |
| 1,000 | plots FULL list | cache ON | 161.3 | 51 | 71.5 | 77 | 197.4 | 200/200 | 0 | 1172 |
| 10,000 | dashboard stats (aggregates) | cache OFF | 272.5 | 428.2 | 625.3 | 694.1 | 21.6 | 0/100 | 1016 | 1781 |
| 10,000 | dashboard stats (aggregates) | cache ON | 280.4 | 7 | 9.5 | 11.3 | 1424.3 | 100/100 | 1 | 78 |
| 10,000 | plots page 1 (limit=100) | cache OFF | 95.9 | 84.9 | 117.2 | 132.6 | 108.7 | 0/100 | 105 | 313 |
| 10,000 | plots page 1 (limit=100) | cache ON | 103.2 | 10.3 | 13.4 | 14.1 | 953.7 | 100/100 | 0 | 125 |
| 10,000 | partners list (500 rows) | cache OFF | 84.6 | 90.2 | 165.6 | 178.7 | 98.6 | 0/100 | 187 | 453 |
| 10,000 | partners list (500 rows) | cache ON | 100.7 | 16.6 | 22.8 | 24.1 | 592.7 | 100/100 | 0 | 188 |
| 10,000 | layouts (master data) | cache OFF | 86.2 | 80.7 | 90.7 | 97.1 | 118.9 | 0/100 | 185 | 281 |
| 10,000 | layouts (master data) | cache ON | 94.9 | 6.4 | 8.4 | 9.3 | 1555.8 | 100/100 | 0 | 63 |
| 10,000 | plots FULL list | cache OFF | 254.9 | 949.8 | 1962.8 | 3961.7 | 8.6 | 0/100 | 371 | 7344 |
| 10,000 | plots FULL list | cache ON | 264.7 | 385.2 | 545.9 | 636.4 | 25.7 | 100/100 | 1 | 4563 |
| 100,000 | dashboard stats (aggregates) | cache OFF | 901 | 1474.7 | 2259.6 | 2269.4 | 5.9 | 0/30 | 267 | 3234 |
| 100,000 | dashboard stats (aggregates) | cache ON | 482.6 | 7.4 | 10.1 | 10.1 | 1313.4 | 30/30 | 1 | 31 |
| 100,000 | plots page 1 (limit=100) | cache OFF | 105.1 | 102.4 | 170.2 | 172.7 | 79.4 | 0/30 | 111 | 94 |
| 100,000 | plots page 1 (limit=100) | cache ON | 106.2 | 9.8 | 12.1 | 12.2 | 967.1 | 30/30 | 0 | 31 |
| 100,000 | partners list (500 rows) | cache OFF | 88.7 | 93.7 | 172.9 | 176.8 | 79 | 0/30 | 53 | 141 |
| 100,000 | partners list (500 rows) | cache ON | 96.9 | 14.3 | 18.3 | 22.4 | 638.7 | 30/30 | 2 | 47 |
| 100,000 | layouts (master data) | cache OFF | 88.3 | 82.6 | 89.5 | 90.9 | 112.3 | 0/30 | 58 | 31 |
| 100,000 | layouts (master data) | cache ON | 89.4 | 6.3 | 8 | 8.1 | 1528.5 | 30/30 | 0 | 31 |

Redis memory after each size (used_memory, keys): 1,000 -> 949 KB, 11 keys; 10,000 -> 1349 KB, 11 keys; 100,000 -> 901 KB, 10 keys

## Findings

- **Aggregates gain the most.** `GET /api/dashboard/stats` reads every plot and payment and sums them in JavaScript. Uncached it grows with data: 388 ms (1k) -> 428 ms (10k) -> 1,475 ms (100k) at p50. Cached it stays about 7 ms, with 0 to 1 database transactions per run.
- **Master data / lists:** layouts 79 -> 6 ms, plots page 87 -> 11 ms, partners 91 -> 17 ms (p50), with the database no longer queried on hits.
- **Full plots list is the weak spot.** Even when cached, returning thousands of rows costs JSON decode + encode in Node (10k rows: 950 ms -> 385 ms p50). It is still faster, but pagination (`?page=&limit=`) is the real fix: the paginated plots call stays about 10 ms at every size. The 100k full list was deliberately not benchmarked (the payload exceeds the 5 MB cache cap and is not a sensible response).
- **Redis memory stayed small** (about 1 MB for the 10 to 11 cached entries).
- The first request after a change is a normal database request (the "cold" column); only repeated reads benefit.
- Caveat: hit ratio here is 100% because the benchmark repeats identical requests with no writes in between. In real use the ratio depends on how often data changes and how varied the filters are; watch `GET /api/platform/cache/stats`.
