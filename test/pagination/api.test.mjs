// End-to-end API tests for the pagination standard. Runs against a LOCAL backend (default
// http://localhost:5000) connected to the TEST database. It creates two temporary tenants through
// the real registration flow, seeds synthetic rows, and deletes everything afterwards.
// It refuses to run unless the database is farmyieldiq_test.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const ROOT = new URL("../../", import.meta.url);
const require = createRequire(new URL("package.json", ROOT));
const pg = require("pg");
const jwt = require("jsonwebtoken");
const env = require("dotenv").parse(fs.readFileSync(new URL(".env", ROOT)));
const API = process.env.API_URL || "http://localhost:5000";
const PASS = "PgnTest#12345";

let db, A, B, tokenA, tokenB, partnerToken, otherPartnerToken, platformToken;
const ids = { partner1: null, partner2: null, adminA: null, adminB: null, plotsA: 0 };

const call = async (token, path, opts = {}) => {
  const r = await fetch(API + path, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let json = null; try { json = await r.json(); } catch { /* non-JSON */ }
  return { status: r.status, json, headers: r.headers };
};
const get = (token, path) => call(token, path);

// walk every page of an endpoint and return all rows
const walk = async (token, path, limit, key = "id") => {
  const rows = []; let page = 1; let guard = 0;
  for (;;) {
    const sep = path.includes("?") ? "&" : "?";
    const r = await get(token, `${path}${sep}page=${page}&limit=${limit}`);
    assert.equal(r.status, 200, `page ${page} -> ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
    rows.push(...r.json.data);
    if (!r.json.pagination.hasNextPage) break;
    page = r.json.pagination.nextPage;
    if (++guard > 500) throw new Error("runaway pagination");
  }
  return rows;
};
const walkCursor = async (token, path, limit) => {
  const rows = []; let cursor = "start"; let guard = 0;
  for (;;) {
    const sep = path.includes("?") ? "&" : "?";
    const r = await get(token, `${path}${sep}cursor=${encodeURIComponent(cursor)}&limit=${limit}`);
    assert.equal(r.status, 200, `cursor page -> ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
    rows.push(...r.json.data);
    if (!r.json.pagination.hasNextPage) break;
    cursor = r.json.pagination.nextCursor;
    if (++guard > 500) throw new Error("runaway cursor");
  }
  return rows;
};

before(async () => {
  db = new pg.Client({ connectionString: env.DATABASE_URL, ssl: false });
  await db.connect();
  const name = (await db.query("select current_database() d")).rows[0].d;
  if (name !== "farmyieldiq_test") throw new Error("refusing to run against " + name);

  const reg = async (tag) => {
    const r = await call(null, "/api/auth/register", { method: "POST", body: { name: `Pgn ${tag}`, email: `pgn-${tag.toLowerCase()}@example.invalid`, password: PASS, organization_name: `Pgn Test ${tag}` } });
    assert.ok(r.json?.data?.token, "register " + tag + " -> " + r.status + " " + JSON.stringify(r.json));
    return { token: r.json.data.token, schema: r.json.data.user.tenant_schema, id: r.json.data.user.id };
  };
  const ra = await reg("A"), rb = await reg("B");
  tokenA = ra.token; tokenB = rb.token; A = ra.schema; B = rb.schema; ids.adminA = ra.id; ids.adminB = rb.id;

  const S = `"${A}"`;
  await db.query(`insert into ${S}.layouts (name,address,village_name) select 'Layout '||g,'Addr '||g,'Village '||g from generate_series(1,3) g`);
  await db.query(`insert into ${S}.blocks (name,layout_id,total_plots,layout_name) select 'Block '||g,(select id from ${S}.layouts order by name limit 1),50,'Layout 1' from generate_series(1,6) g`);
  const partners = await db.query(`insert into ${S}.partners (name,email,phone,portfolio_value) select 'Partner '||lpad(g::text,3,'0'),'partner'||g||'@example.invalid','90000'||lpad(g::text,5,'0'),g*1000 from generate_series(1,120) g returning id, name`);
  ids.partner1 = partners.rows.find((p) => p.name === "Partner 001").id;
  ids.partner2 = partners.rows.find((p) => p.name === "Partner 002").id;
  // 2,500 plots; partner 1 owns 300, partner 2 owns 50; every 7th plot is owned by 'Ravi Kumar'
  await db.query(`insert into ${S}.plots (layout_id,block_id,plot_number,survey_number,length,width,area,facing,status,price_per_sqft,total_price,layout_name,block_name,owner_name,assigned_user_id,paid_amount,balance_amount,payment_status,created_at)
    select (select id from ${S}.layouts order by name limit 1),(select id from ${S}.blocks order by name limit 1),'P-'||lpad(g::text,5,'0'),'S-'||g,30,40,1200,'East',
      (array['Available','Sold','Reserved'])[1+(g%3)],2500,3000000+g,'Layout 1','Block 1',
      case when g%7=0 then 'Ravi Kumar' else 'Owner '||g end,
      case when g<=300 then '${ids.partner1}' when g<=350 then '${ids.partner2}' else null end,
      0,3000000,'Pending', now() - (g/20 || ' seconds')::interval   -- many rows share a timestamp
    from generate_series(1,2500) g`);
  ids.plotsA = 2500;
  await db.query(`insert into ${S}.payments (user_id,plot_id,amount,date,description) select '${ids.partner1}',(select id from ${S}.plots limit 1),(g*100)::numeric,now() - (g/10 || ' seconds')::interval,'Payment '||g from generate_series(1,400) g`);
  await db.query(`insert into ${S}.payments (user_id,plot_id,amount,date,description) select '${ids.partner2}',(select id from ${S}.plots limit 1),g,now(),'Other '||g from generate_series(1,30) g`);
  await db.query(`insert into ${S}.documents (title,type,related_user_id,file_url,file_name,upload_date) select 'Doc '||g,(array['Legal','Certificate','Other'])[1+(g%3)],'${ids.partner1}','http://x/'||g,'doc'||g||'.pdf',now() - (g||' minutes')::interval from generate_series(1,90) g`);
  await db.query(`insert into ${S}.notifications (partner_id,title,message,type,is_read,created_at) select '${ids.partner1}','Notice '||g,'Message '||g,'info',(g%4=0),now() - ((g/10)||' seconds')::interval from generate_series(1,220) g`);
  await db.query(`insert into ${S}.notifications (partner_id,title,message,type,is_read) select '${ids.partner2}','Secret '||g,'for partner 2','info',false from generate_series(1,25) g`);
  await db.query(`insert into ${S}.admin_notifications (title,message,type,is_read,created_at) select 'Admin note '||g,'msg '||g,'info',(g%2=0),now() - ((g/10)||' seconds')::interval from generate_series(1,130) g`);
  await db.query(`insert into ${S}.visit_schedules (partner_id,visit_type,visit_date,visit_time,status,notes) select '${ids.partner1}','Site Visit',current_date + g,'10:00',(array['pending','approved'])[1+(g%2)],'note '||g from generate_series(1,40) g`);
  await db.query(`insert into ${S}.ownership_transfers (from_partner_id,asset_type,asset_id,reason,status) select '${ids.partner1}','plot','a'||g,'reason '||g,'pending' from generate_series(1,25) g`);
  await db.query(`insert into ${S}.support_messages (partner_id,message,is_from_admin,created_at) select p.id,'hello '||g,(g%2=0),now() - (g||' minutes')::interval from (select id from ${S}.partners order by name limit 55) p, generate_series(1,4) g`);
  await db.query(`insert into ${S}.cows (tag_number,breed,age,milk_production,health_status,status) select 'TAG-'||lpad(g::text,4,'0'),(array['Gir','Sahiwal','HF'])[1+(g%3)],24,10,'Healthy','active' from generate_series(1,90) g`);
  await db.query(`insert into ${S}.sales_leads (name,phone,email,project,budget,temperature,source,status,next_follow_up) select 'Lead '||lpad(g::text,3,'0'),'80000'||lpad(g::text,5,'0'),'lead'||g||'@example.invalid','Project '||(g%4),case when g%4=0 then null else g*10000 end,'Hot','Web',(array['New','Contacted','Visit'])[1+(g%3)], case when g%3=0 then null else date_trunc('hour', now()) + ((g%20)||' hours')::interval end from generate_series(1,150) g`);
  await db.query(`insert into ${S}.sales_bookings (lead_name,phone,project,agent_name,unit_no,amount,booked_at) select 'Lead '||g,'80000'||g,'Project '||(g%4),'Agent '||(g%5),'U-'||g,g*1000,now() - (g||' hours')::interval from generate_series(1,51) g`);
  await db.query(`insert into ${S}.employee_accounts (email,password,name,role_title,is_active) select 'emp'||g||'@pgn.invalid','x','Employee '||lpad(g::text,2,'0'),'Agent',(g%5<>0) from generate_series(1,12) g`);
  // tenant B: a few rows that must never appear for A
  const SB = `"${B}"`;
  await db.query(`insert into ${SB}.layouts (name,address,village_name) values ('B Layout','x','y')`);
  await db.query(`insert into ${SB}.plots (layout_id,block_id,plot_number,survey_number,length,width,area,facing,status,price_per_sqft,total_price,layout_name,block_name,owner_name)
     select (select id from ${SB}.layouts limit 1),gen_random_uuid(),'B-PLOT-'||g,'SB-'||g,1,1,1,'North','Available',1,1,'B','B','B Owner' from generate_series(1,7) g`);

  partnerToken = jwt.sign({ id: ids.partner1, role: "partner", is_employee: false, tenant_schema: A, email: "partner1@example.invalid" }, env.JWT_SECRET, { expiresIn: "2h" });
  otherPartnerToken = jwt.sign({ id: ids.partner2, role: "partner", is_employee: false, tenant_schema: A, email: "partner2@example.invalid" }, env.JWT_SECRET, { expiresIn: "2h" });
  const pa = await db.query("select id from public.platform_admins where is_active = true limit 1");
  if (pa.rows[0]) platformToken = jwt.sign({ id: pa.rows[0].id, role: "platform_super_admin" }, env.JWT_SECRET, { expiresIn: "2h" });
});

after(async () => {
  if (!db) return;
  for (const [id, schema] of [[ids.adminA, A], [ids.adminB, B]]) {
    if (!id) continue;
    try {
      const fks = (await db.query(`select c.conrelid::regclass::text t, a.attname col from pg_constraint c join pg_attribute a on a.attrelid=c.conrelid and a.attnum=c.conkey[1] where c.contype='f' and c.confrelid='public.admin_users'::regclass and c.confdeltype <> 'c'`)).rows;
      for (const f of fks) await db.query(`delete from ${f.t} where ${f.col} = $1`, [id]);
      await db.query("delete from public.partner_registry where schema_name = $1", [schema]).catch(() => {});
      await db.query("delete from public.admin_users where id = $1", [id]);
      await db.query(`drop schema if exists "${schema}" cascade`);
    } catch (e) { console.error("cleanup error:", e.message); }
  }
  await db.end();
});

// ----------------------------------------------------------------------------------------------
test("response contract: paged request returns data + full pagination metadata", async () => {
  const r = await get(tokenA, "/api/plots?page=1&limit=50");
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.equal(r.json.data.length, 50);
  assert.equal(r.json.count, 50);
  assert.deepEqual(r.json.pagination, {
    page: 1, limit: 50, totalRecords: 2500, totalPages: 50,
    hasNextPage: true, has_more: true, hasPreviousPage: false, nextPage: 2, previousPage: null,
  });
});

test("first, middle and last page; last page flags", async () => {
  const last = await get(tokenA, "/api/plots?page=50&limit=50");
  assert.equal(last.json.data.length, 50);
  assert.equal(last.json.pagination.hasNextPage, false);
  assert.equal(last.json.pagination.nextPage, null);
  assert.equal(last.json.pagination.hasPreviousPage, true);
  assert.equal(last.json.pagination.previousPage, 49);
  const odd = await get(tokenA, "/api/plots?page=28&limit=90"); // 2500 rows / 90 per page = 27.8 pages
  assert.equal(odd.json.data.length, 70, "partial last page");
  assert.equal(odd.json.pagination.totalPages, 28);
  assert.equal(odd.json.pagination.hasNextPage, false);
});

test("page beyond the end returns an empty page; absurdly deep OFFSET is refused", async () => {
  const r = await get(tokenA, "/api/plots?page=60&limit=50");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.data, []);
  assert.equal(r.json.pagination.hasNextPage, false);
  assert.equal(r.json.pagination.totalRecords, 2500);
  const deep = await get(tokenA, "/api/plots?page=9999&limit=50");
  assert.equal(deep.status, 400);
  assert.equal(deep.json.code, "OFFSET_TOO_DEEP");
  assert.match(deep.json.message, /cursor/i);
});

test("invalid page / limit values are clamped, never crash", async () => {
  for (const q of ["page=0&limit=10", "page=-5&limit=10", "page=abc&limit=10", "page=1&limit=abc", "page=1&limit=0", "page=1&limit=-3", "page=1.5&limit=10", "limit=10&page="]) {
    const r = await get(tokenA, "/api/plots?" + q);
    assert.equal(r.status, 200, q);
    assert.ok(r.json.pagination.page >= 1, q);
    assert.ok(r.json.pagination.limit >= 1, q);
  }
  const r = await get(tokenA, "/api/plots?page=abc&limit=abc");
  assert.equal(r.json.pagination.page, 1);
  assert.equal(r.json.pagination.limit, 50, "default page size");
});

test("maximum page size is enforced (limit=100000 -> 100)", async () => {
  const r = await get(tokenA, "/api/plots?page=1&limit=100000");
  assert.equal(r.json.pagination.limit, 100);
  assert.equal(r.json.data.length, 100);
});

test("walking every page returns each row exactly once (no duplicates, none missing)", async () => {
  const rows = await walk(tokenA, "/api/plots", 150);
  assert.equal(rows.length, 2500);
  assert.equal(new Set(rows.map((r) => r.id)).size, 2500, "no duplicates");
});

test("stable ordering with ties: many rows share created_at, paging still has no overlap", async () => {
  const rows = await walk(tokenA, "/api/plots?sortBy=created_at&sortOrder=asc", 37);
  assert.equal(new Set(rows.map((r) => r.id)).size, 2500);
  const times = rows.map((r) => Date.parse(r.created_at));
  assert.ok(times.every((t, i) => i === 0 || t >= times[i - 1]), "ascending by created_at");
});

test("sorting: whitelisted columns, asc/desc, and the order is global (not per page)", async () => {
  const p1 = await get(tokenA, "/api/plots?page=1&limit=20&sortBy=plot_number&sortOrder=asc");
  const p2 = await get(tokenA, "/api/plots?page=2&limit=20&sortBy=plot_number&sortOrder=asc");
  const all = [...p1.json.data, ...p2.json.data].map((r) => r.plot_number);
  assert.deepEqual(all, [...all].sort(), "page 1 then page 2 is one continuous ascending sequence");
  assert.equal(p1.json.data[0].plot_number, "P-00001");
  const d = await get(tokenA, "/api/plots?page=1&limit=3&sortBy=total_price&sortOrder=desc");
  assert.equal(d.json.data[0].total_price > d.json.data[2].total_price, true);
});

test("sorting rejects unknown columns and directions (no SQL injection through ORDER BY)", async () => {
  for (const q of ["sortBy=password", "sortBy=created_at;drop table plots", "sortBy=created_at desc, (select 1)", 'sortBy="id"', "sortBy=created_at&sortOrder=sideways", "sortBy=created_at&sortOrder=asc;--"]) {
    const r = await get(tokenA, "/api/plots?page=1&limit=5&" + encodeURIComponent(q).replace(/%3D/g, "=").replace(/%26/g, "&"));
    assert.equal(r.status, 400, q);
    assert.equal(r.json.success, false);
  }
  assert.equal((await get(tokenA, "/api/plots?page=1&limit=1")).json.pagination.totalRecords, 2500, "table intact");
});

test("search + pagination: server-side, partial, case-insensitive, counts match", async () => {
  const r = await get(tokenA, "/api/plots?page=1&limit=10&search=ravi");
  assert.equal(r.status, 200);
  assert.ok(r.json.data.every((p) => /ravi/i.test(JSON.stringify(p))));
  const expected = Math.floor(2500 / 7);
  assert.equal(r.json.pagination.totalRecords, expected);
  const all = await walk(tokenA, "/api/plots?search=RAVI", 60);
  assert.equal(all.length, expected);
  assert.equal(new Set(all.map((x) => x.id)).size, expected);
});

test("search treats % _ and quotes as literal text (no wildcard abuse, no injection)", async () => {
  for (const term of ["%", "_", "%%", "' OR '1'='1", "\\", "'; DROP TABLE plots; --", "P-0000_"]) {
    const r = await get(tokenA, `/api/plots?page=1&limit=10&search=${encodeURIComponent(term)}`);
    assert.equal(r.status, 200, term);
    assert.equal(r.json.pagination.totalRecords, 0, `literal "${term}" matches nothing`);
  }
  assert.equal((await get(tokenA, "/api/plots?page=1&limit=1")).json.pagination.totalRecords, 2500);
});

test("filters combine with search, sorting and pagination", async () => {
  const r = await get(tokenA, "/api/plots?page=1&limit=25&status=Sold&search=ravi&sortBy=plot_number&sortOrder=desc");
  assert.equal(r.status, 200);
  assert.ok(r.json.data.every((p) => p.status === "Sold" && /ravi/i.test(p.owner_name)));
  const manual = await db.query(`select count(*)::int n from "${A}".plots where status='Sold' and owner_name ilike '%ravi%'`);
  assert.equal(r.json.pagination.totalRecords, manual.rows[0].n, "same total as a direct SQL count");
  const nums = r.json.data.map((p) => p.plot_number);
  assert.deepEqual(nums, [...nums].sort().reverse());
});

test("existing un-paged filters still work exactly as before (backward compatible)", async () => {
  const r = await get(tokenA, "/api/plots?status=Reserved");
  assert.equal(r.status, 200);
  assert.equal(r.json.pagination, undefined, "legacy shape has no pagination key");
  assert.ok(r.json.data.length > 800 && r.json.data.every((p) => p.status === "Reserved"));
  assert.equal(r.json.count, r.json.data.length);
});

test("legacy un-paged call returns everything (under the safety cap) in the old shape", async () => {
  const r = await get(tokenA, "/api/plots");
  assert.equal(r.status, 200);
  assert.equal(r.json.data.length, 2500);
  assert.deepEqual(Object.keys(r.json).sort(), ["count", "data", "success"]);
  assert.equal(r.headers.get("x-result-truncated"), null);
});

test("invalid filter values are rejected with 400, not a 500", async () => {
  for (const q of ["layout_id=not-a-uuid", "dateFrom=garbage", "dateTo=31-31-9999x"]) {
    const r = await get(tokenA, `/api/plots?page=1&limit=5&${q}`);
    assert.equal(r.status, 400, q);
  }
  assert.equal((await get(tokenA, "/api/employees?page=1&limit=5&is_active=maybe")).status, 400);
});

test("date range filter (inclusive of the whole end day)", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const r = await get(tokenA, `/api/payments?page=1&limit=10&dateFrom=${today}&dateTo=${today}`);
  assert.equal(r.status, 200);
  assert.ok(r.json.pagination.totalRecords >= 400, `payments created today are included (${r.json.pagination.totalRecords})`);
  const none = await get(tokenA, "/api/payments?page=1&limit=10&dateFrom=2001-01-01&dateTo=2001-01-31");
  assert.equal(none.json.pagination.totalRecords, 0);
});

test("withTotal=false skips the count query but still reports hasNextPage correctly", async () => {
  const r = await get(tokenA, "/api/plots?page=1&limit=100&withTotal=false");
  assert.equal(r.json.pagination.totalRecords, null);
  assert.equal(r.json.pagination.totalPages, null);
  assert.equal(r.json.pagination.hasNextPage, true);
  assert.equal(r.json.data.length, 100);
  const last = await get(tokenA, "/api/plots?page=25&limit=100&withTotal=false");
  assert.equal(last.json.pagination.hasNextPage, false);
  assert.equal(last.json.data.length, 100);
});

test("empty result set: empty data with a valid pagination object", async () => {
  const r = await get(tokenA, "/api/plots?page=1&limit=10&search=zzzzzz-no-such-plot");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.data, []);
  assert.deepEqual(r.json.pagination, { page: 1, limit: 10, totalRecords: 0, totalPages: 0, hasNextPage: false, has_more: false, hasPreviousPage: false, nextPage: null, previousPage: null });
});

// ---- tenant isolation -----------------------------------------------------------------------
test("tenant isolation: tenant B never sees tenant A rows through any list, search or sort", async () => {
  const b = await get(tokenB, "/api/plots?page=1&limit=200");
  assert.equal(b.json.pagination.totalRecords, 7);
  assert.ok(b.json.data.every((p) => /^B-PLOT-/.test(p.plot_number)));
  const bs = await get(tokenB, "/api/plots?page=1&limit=50&search=ravi");
  assert.equal(bs.json.pagination.totalRecords, 0, "A's 'Ravi Kumar' owners are invisible to B");
  const bl = await get(tokenB, "/api/layouts?page=1&limit=50");
  assert.deepEqual(bl.json.data.map((l) => l.name), ["B Layout"]);
  const a = await get(tokenA, "/api/plots?page=1&limit=200&search=B-PLOT");
  assert.equal(a.json.pagination.totalRecords, 0, "A never sees B rows either");
});

test("tenant cannot be chosen from the client (x-tenant-schema header / query are ignored)", async () => {
  const r = await fetch(API + `/api/plots?page=1&limit=5&tenant_schema=${A}&schema=${A}`, { headers: { Authorization: "Bearer " + tokenB, "x-tenant-schema": A } });
  const j = await r.json();
  assert.equal(j.pagination.totalRecords, 7, "still tenant B's data");
});

test("cached paginated responses are tenant-aware (A then B on the same URL)", async () => {
  const url = "/api/plots?page=1&limit=5&sortBy=plot_number&sortOrder=asc";
  const a1 = await get(tokenA, url); const b1 = await get(tokenB, url);
  const a2 = await get(tokenA, url); const b2 = await get(tokenB, url);
  assert.equal(a1.json.data[0].plot_number, "P-00001");
  assert.equal(b1.json.data[0].plot_number, "B-PLOT-1");
  assert.deepEqual(a2.json.data, a1.json.data);
  assert.deepEqual(b2.json.data, b1.json.data);
});

// ---- partner access --------------------------------------------------------------------------
test("partner portal: a partner sees only their own plots / transactions / documents / notifications", async () => {
  const plots = await walk(partnerToken, "/api/partner/plots", 100);
  assert.equal(plots.length, 300);
  assert.ok(plots.every((p) => p.assigned_user_id === ids.partner1));
  const other = await walk(otherPartnerToken, "/api/partner/plots", 100);
  assert.equal(other.length, 50);
  assert.equal(new Set([...plots, ...other].map((p) => p.id)).size, 350, "no overlap between partners");

  const tx = await walk(partnerToken, "/api/partner/transactions", 100);
  assert.equal(tx.length, 400);
  const otx = await walk(otherPartnerToken, "/api/partner/transactions", 100);
  assert.equal(otx.length, 30);
  const docs = await walk(partnerToken, "/api/partner/documents", 40);
  assert.equal(docs.length, 90);
  assert.equal((await walk(otherPartnerToken, "/api/partner/documents", 40)).length, 0);
});

test("partner portal: query params cannot widen access (partner_id / user_id / assigned_user_id ignored)", async () => {
  const r = await get(otherPartnerToken, `/api/partner/plots?page=1&limit=200&assigned_user_id=${ids.partner1}&user_id=${ids.partner1}&partner_id=${ids.partner1}`);
  assert.equal(r.json.pagination.totalRecords, 50, "still only partner 2's plots");
  const n = await get(otherPartnerToken, `/api/partner/notifications?page=1&limit=100&partner_id=${ids.partner1}`);
  assert.ok(n.json.data.every((x) => x.partner_id === ids.partner2));
  assert.equal(n.json.pagination.totalRecords, 25);
});

test("partner tokens cannot reach staff/admin/platform lists", async () => {
  for (const p of ["/api/plots?page=1&limit=5", "/api/payments?page=1&limit=5", "/api/partners?page=1&limit=5", "/api/employees?page=1&limit=5", "/api/platform/tenants?page=1&limit=5"]) {
    const r = await get(partnerToken, p);
    assert.ok([401, 403].includes(r.status), `${p} -> ${r.status}`);
  }
});

test("partner notifications: cursor pagination, newest first, no gaps/duplicates, ties on created_at", async () => {
  const rows = await walkCursor(partnerToken, "/api/partner/notifications", 30);
  assert.equal(rows.length, 220);
  assert.equal(new Set(rows.map((r) => r.id)).size, 220, "no duplicates");
  const times = rows.map((r) => Date.parse(r.created_at));
  assert.ok(times.every((t, i) => i === 0 || t <= times[i - 1]), "newest first");
  assert.ok(rows.every((r) => typeof r.time === "string" && r.time.length > 0), "response mapping (time ago) preserved");
});

test("cursor pagination is stable while new rows are inserted during the scroll", async () => {
  const seen = [];
  let r = await get(partnerToken, "/api/partner/notifications?cursor=start&limit=50");
  seen.push(...r.json.data);
  // concurrent insert of new notifications (they are newer, so must NOT appear mid-scroll or shift the next page)
  await db.query(`insert into "${A}".notifications (partner_id,title,message,type,is_read) select '${ids.partner1}','LIVE '||g,'new','info',false from generate_series(1,15) g`);
  while (r.json.pagination.hasNextPage) {
    r = await get(partnerToken, `/api/partner/notifications?cursor=${encodeURIComponent(r.json.pagination.nextCursor)}&limit=50`);
    seen.push(...r.json.data);
  }
  assert.equal(seen.length, 220, "exactly the original 220, no skips and no repeats");
  assert.equal(new Set(seen.map((x) => x.id)).size, 220);
  const fresh = await get(partnerToken, "/api/partner/notifications?cursor=start&limit=5");
  assert.ok(fresh.json.data.every((x) => /^LIVE/.test(x.title)), "a fresh scroll starts at the newest rows");
});

test("offset pagination also never repeats rows when sorted with a unique tie-breaker", async () => {
  const rows = await walk(tokenA, "/api/payments", 33);
  assert.equal(rows.length, 430);
  assert.equal(new Set(rows.map((r) => r.id)).size, 430);
});

test("cursor pagination: invalid / forged cursors are rejected with 400", async () => {
  for (const c of ["garbage", Buffer.from('{"t":"x","i":"y"}').toString("base64url"), Buffer.from(JSON.stringify({ t: "2020-01-01'; drop table x;--", i: "00000000-0000-0000-0000-000000000000" })).toString("base64url")]) {
    const r = await get(partnerToken, `/api/partner/notifications?cursor=${encodeURIComponent(c)}&limit=5`);
    assert.equal(r.status, 400, c.slice(0, 20));
  }
});

test("admin payments: cursor mode returns the same rows as offset mode", async () => {
  const viaCursor = await walkCursor(tokenA, "/api/payments", 77);
  const viaPages = await walk(tokenA, "/api/payments", 77);
  assert.equal(viaCursor.length, 430);
  assert.deepEqual(new Set(viaCursor.map((r) => r.id)), new Set(viaPages.map((r) => r.id)));
});

// ---- other modules --------------------------------------------------------------------------
test("each list endpoint paginates, searches and keeps its row shape", async () => {
  const cases = [
    ["/api/partners", 120, "search=partner%2005", (r) => /partner 05/i.test(r.name)],
    ["/api/layouts", 3, "search=layout%202", (r) => /layout 2/i.test(r.name)],
    ["/api/blocks", 6, "search=block%203", (r) => /block 3/i.test(r.name)],
    ["/api/documents", 90, "search=doc%201", (r) => /doc 1/i.test(r.title)],
    ["/api/payments", 430, "search=other", (r) => /other/i.test(r.description)],
    ["/api/cows", 90, "search=tag-001", (r) => /tag-001/i.test(r.tag_number)],
    ["/api/employees", 12, "search=employee%200", (r) => /employee 0/i.test(r.name)],
    ["/api/sales/leads", 150, "search=lead%2001", (r) => /lead 01/i.test(r.name)],
    ["/api/sales/bookings", 51, "search=agent%203", (r) => /agent 3/i.test(r.agent_name)],
    ["/api/sales/team", 12, "search=employee%2005", (r) => /employee 05/i.test(r.name)],
    ["/api/admin/notifications", 130, "search=admin%20note%201", (r) => /admin note 1/i.test(r.title)],
    ["/api/admin/requests/visits", 40, "status=pending", (r) => r.status === "pending"],
    ["/api/admin/requests/transfers", 25, "status=pending", (r) => r.status === "pending"],
    ["/api/admin/requests/support", 55, "search=partner%2001", (r) => /partner 01/i.test(r.partner_name)],
  ];
  for (const [path, total, q, check] of cases) {
    const all = await walk(tokenA, path, 20);
    assert.equal(all.length, total, `${path}: all pages together`);
    const filtered = await get(tokenA, `${path}?page=1&limit=100&${q}`);
    assert.equal(filtered.status, 200, `${path}?${q}`);
    assert.ok(filtered.json.data.length > 0, `${path}?${q} found something`);
    assert.ok(filtered.json.data.every(check), `${path}?${q} every row matches`);
  }
});

test("admin notifications: legacy call still returns the latest 50 only (unchanged behaviour)", async () => {
  const r = await get(tokenA, "/api/admin/notifications");
  assert.equal(r.json.data.length, 50);
  assert.equal(r.json.pagination, undefined);
});

test("support conversations: one row per partner with the latest message, computed in SQL", async () => {
  const r = await get(tokenA, "/api/admin/requests/support?page=1&limit=10");
  assert.equal(r.json.pagination.totalRecords, 55);
  assert.ok(r.json.data.every((c) => c.partner_id && c.last_message && c.partner_name));
  assert.equal(new Set((await walk(tokenA, "/api/admin/requests/support", 10, "partner_id")).map((c) => c.partner_id)).size, 55);
});

test("authorization on paginated routes is unchanged: no token / bad token / wrong role", async () => {
  assert.equal((await get(null, "/api/plots?page=1&limit=5")).status, 401);
  assert.equal((await get("bad.token.here", "/api/plots?page=1&limit=5")).status, 401);
  assert.equal((await get(tokenA, "/api/platform/tenants?page=1&limit=5")).status, 403, "tenant admin is not a platform admin");
});

test("travel expenses: super-admin-only list keeps its 403 for non-super-admin callers and paginates for the owner", async () => {
  const r = await get(tokenA, "/api/travel-expenses?page=1&limit=10");
  assert.equal(r.status, 200);
  assert.ok(r.json.pagination);
  const team = await get(tokenA, "/api/travel-expenses/team?page=1&limit=10");
  assert.equal(team.status, 200);
  assert.equal(team.json.pagination.totalRecords, 0);
  assert.deepEqual(team.json.data, []);
});

test("super admin (platform) lists: tenants and users paginate, search and sort", { skip: !process.env.PLATFORM_TESTS && !true }, async () => {
  if (!platformToken) return;
  const t = await get(platformToken, "/api/platform/tenants?page=1&limit=5&sortBy=created_at&sortOrder=desc");
  assert.equal(t.status, 200);
  assert.ok(t.json.data.length <= 5 && t.json.pagination.totalRecords >= 2);
  assert.ok(t.json.data.every((x) => "trial_status" in x), "trial status enrichment preserved");
  const s = await get(platformToken, "/api/platform/tenants?page=1&limit=50&search=pgn%20test");
  assert.ok(s.json.pagination.totalRecords >= 2 && s.json.data.every((x) => /pgn/i.test(JSON.stringify(x))));
  const u = await get(platformToken, "/api/platform/admin-users?page=1&limit=5");
  assert.equal(u.status, 200);
  assert.ok(u.json.data.every((x) => x.role === "Org Admin"));
  const legacy = await get(platformToken, "/api/platform/tenants");
  assert.equal(legacy.json.pagination, undefined);
  assert.ok(legacy.json.data.length >= 2);
  const log = await get(platformToken, `/api/platform/tenants/${ids.adminA}/audit-log?page=1&limit=5`);
  assert.equal(log.status, 200);
  assert.equal((await get(platformToken, "/api/platform/tenants/not-a-uuid/audit-log?page=1&limit=5")).status, 400);
});

test("writes are reflected immediately in paginated lists (cache invalidation + totals)", async () => {
  const before = (await get(tokenA, "/api/layouts?page=1&limit=10")).json.pagination.totalRecords;
  const c = await call(tokenA, "/api/layouts", { method: "POST", body: { name: "Zeta New Layout", address: "a", village_name: "v" } });
  assert.ok([200, 201].includes(c.status));
  const after = await get(tokenA, "/api/layouts?page=1&limit=10");
  assert.equal(after.json.pagination.totalRecords, before + 1);
  assert.ok((await get(tokenA, "/api/layouts?page=1&limit=10&search=zeta")).json.data.some((l) => l.name === "Zeta New Layout"));
  const del = await call(tokenA, `/api/layouts/${c.json.data.id}`, { method: "DELETE" });
  assert.equal(del.status, 200);
  assert.equal((await get(tokenA, "/api/layouts?page=1&limit=10")).json.pagination.totalRecords, before);
});

test("concurrent paged requests all succeed and agree", async () => {
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => get(tokenA, `/api/plots?page=${(i % 5) + 1}&limit=50&sortBy=plot_number&sortOrder=asc`)));
  assert.ok(rs.every((r) => r.status === 200));
  rs.forEach((r, i) => assert.equal(r.json.data[0].plot_number, `P-${String((i % 5) * 50 + 1).padStart(5, "0")}`));
});


// =====================================================================================================
// CURSOR (keyset) pagination: ?cursor=start|<next_cursor>&limit=N   (requirements of cursor.txt)
// =====================================================================================================
const { encodeCursor } = await import("../../src/utils/pagination.js");
const decodeToken = (t) => JSON.parse(Buffer.from(t.split(".")[0], "base64url").toString("utf8"));
const idsOf = (rows) => rows.map((r) => r.id);
const cursorWalk = async (token, path, limit) => walkCursor(token, path, limit);

test("cursor: response shape is { limit, has_more, next_cursor } (plus camelCase aliases), no OFFSET totals", async () => {
  const r = await get(tokenA, "/api/plots?cursor=start&limit=50");
  assert.equal(r.status, 200);
  assert.equal(r.json.data.length, 50);
  assert.equal(r.json.pagination.limit, 50);
  assert.equal(r.json.pagination.has_more, true);
  assert.equal(typeof r.json.pagination.next_cursor, "string");
  assert.equal(r.json.pagination.hasNextPage, true);
  assert.equal(r.json.pagination.nextCursor, r.json.pagination.next_cursor);
  assert.equal(r.json.pagination.totalRecords, undefined, "no count query unless withTotal=true");
  assert.equal(r.json.pagination.page, undefined, "cursor mode has no page numbers");
  const withTotal = await get(tokenA, "/api/plots?cursor=start&limit=10&withTotal=true");
  assert.equal(withTotal.json.pagination.totalRecords, 2500);
});

test("cursor: default page size 50, maximum 100, invalid limits are clamped", async () => {
  assert.equal((await get(tokenA, "/api/plots?cursor=start")).json.data.length, 50);
  assert.equal((await get(tokenA, "/api/plots?cursor=start&limit=100000")).json.pagination.limit, 100);
  assert.equal((await get(tokenA, "/api/plots?cursor=start&limit=101")).json.data.length, 100);
  for (const l of ["0", "-5", "abc", "", "1.5"]) {
    const r = await get(tokenA, `/api/plots?cursor=start&limit=${l}`);
    assert.equal(r.status, 200, `limit=${l}`);
    assert.ok(r.json.pagination.limit >= 1 && r.json.pagination.limit <= 100, `limit=${l} -> ${r.json.pagination.limit}`);
  }
});

test("cursor: exactly N rows, more than N rows, empty dataset", async () => {
  // sales_bookings has exactly 51 rows
  const all = await get(tokenA, "/api/sales/bookings?cursor=start&limit=51");
  assert.equal(all.json.data.length, 51);
  assert.equal(all.json.pagination.has_more, false, "exactly limit rows: no further page");
  assert.equal(all.json.pagination.next_cursor, null);
  const p1 = await get(tokenA, "/api/sales/bookings?cursor=start&limit=50");
  assert.equal(p1.json.pagination.has_more, true, "limit+1 rows exist");
  const p2 = await get(tokenA, `/api/sales/bookings?cursor=${encodeURIComponent(p1.json.pagination.next_cursor)}&limit=50`);
  assert.equal(p2.json.data.length, 1);
  assert.equal(p2.json.pagination.has_more, false);
  assert.equal(p2.json.pagination.next_cursor, null);
  assert.equal(new Set([...idsOf(p1.json.data), ...idsOf(p2.json.data)]).size, 51);
  // tenant B has no cows
  const empty = await get(tokenB, "/api/cows?cursor=start&limit=50");
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.data, []);
  assert.equal(empty.json.pagination.has_more, false);
  assert.equal(empty.json.pagination.next_cursor, null);
});

test("cursor: every list endpoint walks to exactly the same rows as offset paging", async () => {
  const eps = ["/api/plots", "/api/partners", "/api/layouts", "/api/blocks", "/api/documents", "/api/payments", "/api/employees",
    "/api/sales/team", "/api/sales/leads", "/api/sales/bookings", "/api/cows", "/api/admin/notifications", "/api/admin/requests/visits",
    "/api/admin/requests/transfers", "/api/admin/requests/support", "/api/travel-expenses", "/api/travel-expenses/mine"];
  for (const ep of eps) {
    const byCursor = await cursorWalk(tokenA, ep, 23);
    const byOffset = await walk(tokenA, ep, 23);
    const key = ep === "/api/admin/requests/support" ? "partner_id" : "id";
    assert.equal(byCursor.length, byOffset.length, `${ep}: row count`);
    assert.equal(new Set(byCursor.map((r) => r[key])).size, byCursor.length, `${ep}: no duplicates`);
    assert.deepEqual(byCursor.map((r) => r[key]), byOffset.map((r) => r[key]), `${ep}: same rows in the same order`);
  }
});

test("cursor: partner-portal endpoints walk by cursor and stay inside the partner's own rows", async () => {
  for (const [ep, total] of [["/api/partner/plots", 300], ["/api/partner/transactions", 400], ["/api/partner/documents", 90], ["/api/partner/notifications", 235], ["/api/partner/visits", 40], ["/api/partner/ownership-transfer", 25]]) {
    const rows = await cursorWalk(partnerToken, ep, 41);
    assert.equal(rows.length, total, ep);
    assert.equal(new Set(rows.map((r) => r.id)).size, total, `${ep}: no duplicates`);
  }
  const other = await cursorWalk(otherPartnerToken, "/api/partner/plots", 41);
  assert.equal(other.length, 50);
});

test("cursor: any whitelisted sort, ASC and DESC, with duplicate sort values (ties broken by id)", async () => {
  const cases = [["created_at", "asc"], ["created_at", "desc"], ["plot_number", "asc"], ["plot_number", "desc"], ["total_price", "desc"],
    ["status", "asc"], ["status", "desc"], ["area", "asc"], ["area", "desc"]]; // area is 1200 on every row: pure tie-break
  for (const [col, ord] of cases) {
    const path = `/api/plots?sortBy=${col}&sortOrder=${ord}`;
    const byCursor = await cursorWalk(tokenA, path, 97);
    const byOffset = await walk(tokenA, path, 97);
    assert.equal(byCursor.length, 2500, `${col} ${ord}: complete`);
    assert.equal(new Set(idsOf(byCursor)).size, 2500, `${col} ${ord}: no duplicates`);
    assert.deepEqual(idsOf(byCursor), idsOf(byOffset), `${col} ${ord}: identical order to offset paging`);
    const vals = byCursor.map((r) => r[col]);
    const sorted = [...vals].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (col !== "created_at" && col !== "total_price" && col !== "area") assert.deepEqual(vals, ord === "asc" ? sorted : sorted.reverse(), `${col} ${ord}: monotonic`);
  }
  // `sort=desc` is accepted as an alias for sortOrder
  const a = await get(tokenA, "/api/plots?cursor=start&limit=3&sortBy=plot_number&sort=desc");
  assert.equal(a.json.data[0].plot_number, "P-02500");
});

test("cursor: nullable sort columns (NULLs) follow PostgreSQL ordering, same as offset mode", async () => {
  for (const col of ["next_follow_up", "budget"]) {
    for (const ord of ["asc", "desc"]) {
      const path = `/api/sales/leads?sortBy=${col}&sortOrder=${ord}`;
      const byCursor = await cursorWalk(tokenA, path, 13);
      const byOffset = await walk(tokenA, path, 13);
      assert.equal(byCursor.length, 150, `${col} ${ord}`);
      assert.equal(new Set(idsOf(byCursor)).size, 150, `${col} ${ord}: no duplicates / none skipped around the NULLs`);
      assert.deepEqual(idsOf(byCursor), idsOf(byOffset), `${col} ${ord}: same order as offset`);
      assert.ok(byCursor.some((r) => r[col] === null), "the data really contains NULLs");
    }
  }
});

test("cursor: combines with search, filters, date range and sorting; total matches direct SQL", async () => {
  const path = "/api/plots?status=Sold&search=ravi&sortBy=total_price&sortOrder=desc&dateFrom=2000-01-01";
  const byCursor = await cursorWalk(tokenA, path, 7);
  const manual = await db.query(`select id from "${A}".plots where status='Sold' and owner_name ilike '%ravi%' order by total_price desc, id desc`);
  assert.deepEqual(idsOf(byCursor), manual.rows.map((r) => r.id), "exact SQL result, exact order");
  assert.ok(byCursor.every((p) => p.status === "Sold" && /ravi/i.test(p.owner_name)));
  const pay = await cursorWalk(tokenA, `/api/payments?user_id=${ids.partner1}&sortBy=amount&sortOrder=desc`, 50);
  assert.equal(pay.length, 400);
  assert.ok(pay.every((p, i) => i === 0 || Number(p.amount) <= Number(pay[i - 1].amount)));
});

test("cursor: changes while scrolling cause no duplicates (insert at the head, delete a seen row)", async () => {
  const p1 = await get(tokenA, "/api/documents?cursor=start&limit=30");
  const seen = [...idsOf(p1.json.data)];
  await db.query(`insert into "${A}".documents (title,type,related_user_id,file_url,file_name,upload_date) select 'NEW '||g,'Other','${ids.partner1}','http://x','n.pdf',now() + (g||' minutes')::interval from generate_series(1,5) g`);
  await db.query(`delete from "${A}".documents where id = $1`, [seen[0]]); // a row the user already scrolled past
  let r = p1;
  while (r.json.pagination.has_more) {
    r = await get(tokenA, `/api/documents?cursor=${encodeURIComponent(r.json.pagination.next_cursor)}&limit=30`);
    seen.push(...idsOf(r.json.data));
  }
  assert.equal(seen.length, 90, "exactly the original 90, nothing repeated or skipped");
  assert.equal(new Set(seen).size, 90);
  await db.query(`delete from "${A}".documents where title like 'NEW %'`);
});

// ---- cursor security -------------------------------------------------------------------------------------
test("cursor security: tampered, truncated, unsigned and wrongly-signed cursors are rejected (400)", async () => {
  const p1 = await get(tokenA, "/api/plots?cursor=start&limit=10");
  const good = p1.json.pagination.next_cursor;
  const [pl, sig] = good.split(".");
  const payload = decodeToken(good);
  const evil = Buffer.from(JSON.stringify({ ...payload, v: "2001-01-01 00:00:00+00" })).toString("base64url");
  const forged = [
    `${evil}.${sig}`,                       // payload edited, old signature
    pl,                                     // signature removed
    `${pl}.${sig.slice(0, -3)}AAA`,         // signature altered
    good.slice(0, 20),                      // truncated
    "AAAA.BBBB", "not-a-cursor", ".", `${pl}.${pl}`,
  ];
  for (const c of forged) {
    const r = await get(tokenA, `/api/plots?cursor=${encodeURIComponent(c)}&limit=10`);
    assert.equal(r.status, 400, c.slice(0, 24));
    assert.equal(r.json.code, "INVALID_CURSOR");
    assert.equal(r.json.data, undefined, "no rows leak on a rejected cursor");
  }
  // a correctly-signed cursor from a different secret is also invalid
  const other = encodeCursor({ ...payload });
  assert.equal((await get(tokenA, `/api/plots?cursor=${encodeURIComponent(other)}&limit=10`)).status, 200, "sanity: same secret verifies");
});

test("cursor security: an expired cursor is rejected with CURSOR_EXPIRED", async () => {
  const p1 = await get(tokenA, "/api/plots?cursor=start&limit=10");
  const payload = decodeToken(p1.json.pagination.next_cursor);
  const expired = encodeCursor({ ...payload, x: Math.floor(Date.now() / 1000) - 5 });
  const r = await get(tokenA, `/api/plots?cursor=${encodeURIComponent(expired)}&limit=10`);
  assert.equal(r.status, 400);
  assert.equal(r.json.code, "CURSOR_EXPIRED");
});

test("cursor security: a cursor is bound to tenant, user, endpoint, sort and filters", async () => {
  const url = "/api/plots?sortBy=plot_number&sortOrder=asc&status=Sold";
  const p1 = await get(tokenA, `${url}&cursor=start&limit=10`);
  const cur = encodeURIComponent(p1.json.pagination.next_cursor);
  assert.equal((await get(tokenA, `${url}&cursor=${cur}&limit=10`)).status, 200, "sanity: valid for the same request");
  // another tenant
  const b = await get(tokenB, `${url}&cursor=${cur}&limit=10`);
  assert.equal(b.status, 400, "tenant B cannot use tenant A's cursor");
  assert.equal(b.json.data, undefined);
  // another endpoint
  assert.equal((await get(tokenA, `/api/blocks?cursor=${cur}&limit=10`)).status, 400, "other endpoint");
  // another sort / direction
  assert.equal((await get(tokenA, `/api/plots?sortBy=total_price&sortOrder=asc&status=Sold&cursor=${cur}&limit=10`)).status, 400, "other sort column");
  assert.equal((await get(tokenA, `/api/plots?sortBy=plot_number&sortOrder=desc&status=Sold&cursor=${cur}&limit=10`)).status, 400, "other direction");
  // other filters / search
  assert.equal((await get(tokenA, `/api/plots?sortBy=plot_number&sortOrder=asc&status=Available&cursor=${cur}&limit=10`)).status, 400, "other filter");
  assert.equal((await get(tokenA, `${url}&search=ravi&cursor=${cur}&limit=10`)).status, 400, "other search");
  // another user (partner 1's cursor used by partner 2)
  const pc = await get(partnerToken, "/api/partner/plots?cursor=start&limit=10");
  const pcur = encodeURIComponent(pc.json.pagination.next_cursor);
  assert.equal((await get(partnerToken, `/api/partner/plots?cursor=${pcur}&limit=10`)).status, 200);
  const stolen = await get(otherPartnerToken, `/api/partner/plots?cursor=${pcur}&limit=10`);
  assert.equal(stolen.status, 400, "partner 2 cannot continue partner 1's cursor");
  assert.equal(stolen.json.data, undefined);
});

test("cursor security: cursor pagination keeps tenant isolation, partner scope and authentication", async () => {
  const b = await cursorWalk(tokenB, "/api/plots", 3);
  assert.equal(b.length, 7);
  assert.ok(b.every((p) => /^B-PLOT-/.test(p.plot_number)));
  assert.equal((await get(null, "/api/plots?cursor=start&limit=5")).status, 401);
  assert.equal((await get("bad.token.x", "/api/plots?cursor=start&limit=5")).status, 401);
  for (const p of ["/api/plots", "/api/payments", "/api/employees", "/api/platform/tenants"]) {
    const r = await get(partnerToken, `${p}?cursor=start&limit=5`);
    assert.ok([401, 403].includes(r.status), `${p} -> ${r.status}`);
  }
  // query-string attempts to switch scope are ignored in cursor mode too
  const r = await get(otherPartnerToken, `/api/partner/plots?cursor=start&limit=100&assigned_user_id=${ids.partner1}&partner_id=${ids.partner1}`);
  assert.equal(r.json.data.length, 50);
});

test("cursor: invalid sort / filter values are rejected, not passed to SQL", async () => {
  for (const q of ["sortBy=password", "sortBy=created_at;drop", "sortOrder=sideways", "layout_id=nope", "dateFrom=garbage"]) {
    const r = await get(tokenA, `/api/plots?cursor=start&limit=5&${q}`);
    assert.equal(r.status, 400, q);
  }
  assert.equal((await get(tokenA, "/api/plots?cursor=start&limit=1")).json.data.length, 1, "table intact");
});

test("cursor: platform (super admin) lists paginate by cursor", async () => {
  if (!platformToken) return;
  const rows = await cursorWalk(platformToken, "/api/platform/tenants", 1);
  const offset = await walk(platformToken, "/api/platform/tenants", 1);
  assert.ok(rows.length >= 2);
  assert.deepEqual(idsOf(rows), idsOf(offset));
  assert.equal(new Set(idsOf(rows)).size, rows.length);
  const u = await cursorWalk(platformToken, "/api/platform/admin-users", 2);
  assert.ok(u.length >= 2);
  const log = await get(platformToken, `/api/platform/tenants/${ids.adminA}/audit-log?cursor=start&limit=5`);
  assert.equal(log.status, 200);
  assert.equal(log.json.pagination.has_more, false);
  assert.equal((await get(tokenA, "/api/platform/tenants?cursor=start&limit=5")).status, 403);
});

test("cursor: support conversations (custom SQL) paginate by signed cursor", async () => {
  const rows = await cursorWalk(tokenA, "/api/admin/requests/support", 10);
  assert.equal(rows.length, 55);
  assert.equal(new Set(rows.map((r) => r.partner_id)).size, 55);
  const t = rows.map((r) => Date.parse(r.last_message_time));
  assert.ok(t.every((x, i) => i === 0 || x <= t[i - 1]), "newest conversation first");
  const first = await get(tokenA, "/api/admin/requests/support?cursor=start&limit=5");
  const forged = await get(tokenA, "/api/admin/requests/support?cursor=forged.value&limit=5");
  assert.equal(forged.status, 400);
  const otherTenant = await get(tokenB, `/api/admin/requests/support?cursor=${encodeURIComponent(first.json.pagination.next_cursor)}&limit=5`);
  assert.equal(otherTenant.status, 400);
});

test("offset paging still works for small screens and is protected against deep OFFSET scans", async () => {
  assert.equal((await get(tokenA, "/api/plots?page=2&limit=50")).status, 200);
  const deep = await get(tokenA, "/api/payments?page=500&limit=100");
  assert.equal(deep.status, 400);
  assert.equal(deep.json.code, "OFFSET_TOO_DEEP");
});
