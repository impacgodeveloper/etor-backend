// Sales leads: API (paged lists + summary) vs the OLD on-phone calculations, on ONE temporary tenant (removed at the end).
import { createRequire } from "module";
import fs from "fs";
const B = "C:/Users/impac/Downloads/FarmyeildIq 2 (1)/FarmyeildIq 2/FarmyeildIq/farmIQ/etor-backend-main";
const rq = createRequire(B + "/package.json");
const pg = rq("pg"), jwt = rq("jsonwebtoken");
const env = rq("dotenv").parse(fs.readFileSync(B + "/.env"));
const API = "http://localhost:5000";
const db = new pg.Client({ connectionString: env.DATABASE_URL, ssl: false }); await db.connect();
if ((await db.query("select current_database() d")).rows[0].d !== "farmyieldiq_test") throw new Error("not the test database");
let adminId = null, tenant = null, fail = 0;
const ok = (c, m) => { console.log(c ? "PASS" : "FAIL", m); if (!c) fail++; };
const cleanup = async () => {
  try {
    if (adminId) {
      const fks = (await db.query(`select c.conrelid::regclass::text t, a.attname col from pg_constraint c join pg_attribute a on a.attrelid=c.conrelid and a.attnum=c.conkey[1] where c.contype='f' and c.confrelid='public.admin_users'::regclass`)).rows;
      for (const f of fks) await db.query(`delete from ${f.t} where ${f.col} = $1`, [adminId]).catch(() => {});
      await db.query("delete from public.partner_registry where schema_name = $1", [tenant]).catch(() => {});
      await db.query("delete from public.admin_users where id = $1", [adminId]);
    }
    if (tenant) await db.query(`drop schema if exists "${tenant}" cascade`);
  } catch (e) { console.log("cleanup error:", e.message); }
  await db.end();
};
// ---- the OLD client logic, copied from SalesProvider / the screens ----
const normStatus = (raw) => { const s = (raw ?? "new").toString().trim().toLowerCase(); if (["new", "contacted", "site_visit", "negotiation", "booked", "lost"].includes(s)) return s; if (s === "converted" || s === "closed") return "booked"; return "new"; };
try {
  const reg = await (await fetch(API + "/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Leads Verify", email: "leads-verify@example.invalid", password: "LeadsVerify#12345", organization_name: "Leads Verify Tenant" }) })).json();
  adminId = reg.data.user.id; tenant = reg.data.user.tenant_schema; const S = `"${tenant}"`;
  const H = { Authorization: "Bearer " + jwt.sign({ id: adminId, role: "super_admin", is_employee: false, tenant_schema: tenant, email: "leads-verify@example.invalid" }, env.JWT_SECRET, { expiresIn: "2h" }), "x-cache-bypass": "1" };
  const get = async (u) => (await fetch(API + u, { headers: H })).json();
  // 3 agents (two share a name on purpose)
  const ag = (await db.query(`insert into ${S}.employee_accounts (email,password,name,role_title) values ('a1@x.invalid','x','Asha','Sales Associates'),('a2@x.invalid','x','Bala','Sales Associates'),('a3@x.invalid','x','Asha','Sales Executive') returning id,name`)).rows;
  // 2,400 leads with messy statuses / temperatures / follow-up dates (some NULL), tz-boundary-ish times
  await db.query(`create temp table agents as select row_number() over () n, id from ${S}.employee_accounts`);
  await db.query(`insert into ${S}.sales_leads (name,phone,email,project,temperature,status,assigned_to_id,next_follow_up,created_at)
    select 'Lead '||g, '9'||lpad(g::text,9,'0'), case when g%7=0 then 'person'||g||'@mail.invalid' end, (array['Green Valley','Mango Meadows','Coconut Grove'])[1+g%3],
           (array['hot','warm','cold','new',null])[1+g%5],
           (array['new','Contacted ','SITE_VISIT','negotiation','booked','lost','converted','closed','weird',null,'  New'])[1+g%11],
           case when g%13=0 then null else (select id from agents where n=1+(g%3)) end,
           case when g%4=0 then null else date_trunc('day', now()) + ((g%9)-4 || ' days')::interval + ((g%24) || ' hours')::interval end,
           now() - (g || ' minutes')::interval from generate_series(1,2400) g`);
  await db.query(`insert into ${S}.sales_notes (lead_id,type,text,author) select l.id, (array['note','site_visit','call','site_visit'])[1+(row_number() over ())::int%4], 'n', 'a' from ${S}.sales_leads l, generate_series(1,2) where random() < 0.4`);
  await db.query(`analyze ${S}.sales_leads`);
  const all = (await db.query(`select id,name,phone,project,temperature,status,assigned_to_id,next_follow_up,created_at from ${S}.sales_leads`)).rows.map((r) => ({ ...r, st: normStatus(r.status), assigned: r.assigned_to_id ?? "" }));
  const notes = (await db.query(`select lead_id,type from ${S}.sales_notes`)).rows;

  // ---- summary vs old getters
  const sum = (await get("/api/sales/leads/summary")).data;
  ok(sum.total === all.length, `summary total ${sum.total} = ${all.length}`);
  ok(sum.hot === all.filter((l) => (l.temperature ?? "new") === "hot").length, `summary hot ${sum.hot}`);
  const exSt = {}; for (const s of ["new", "contacted", "site_visit", "negotiation", "booked", "lost"]) exSt[s] = all.filter((l) => l.st === s).length;
  ok(JSON.stringify(sum.by_status) === JSON.stringify(exSt), `by_status matches (${JSON.stringify(exSt)})`);
  let badAg = 0;
  for (const a of ag) {
    const mine = all.filter((l) => l.assigned === a.id), mineIds = new Set(mine.map((l) => l.id));
    const e = { leads: mine.length, visits: notes.filter((n) => mineIds.has(n.lead_id) && n.type === "site_visit").length };
    const g = sum.by_agent.find((x) => x.agent_id === a.id);
    if (!g || g.leads !== e.leads || g.site_visits !== e.visits) { badAg++; console.log("  agent diff", a.name, e, g); }
  }
  ok(badAg === 0, `per-agent leads and site visits match for ${ag.length} agents`);

  // ---- walk every page with a filter set and compare with the old local filtering (order + membership)
  const walk = async (qs) => { const out = []; let cur = "start", pages = 0, total = null; for (;;) { const j = await get(`/api/sales/leads?${qs}&limit=200&cursor=${encodeURIComponent(cur)}&withTotal=true`); if (!j.success) throw new Error(JSON.stringify(j)); out.push(...j.data); pages++; total = j.pagination.totalRecords ?? total; if (!j.pagination.has_more) break; cur = j.pagination.next_cursor; } return { out, pages, total }; };
  const cmp = async (label, qs, pred, sortFn) => {
    const exp = all.filter(pred).sort(sortFn); const { out, pages, total } = await walk(qs);
    const same = out.length === exp.length && out.every((r, i) => r.id === exp[i].id);
    const dup = new Set(out.map((r) => r.id)).size !== out.length;
    ok(same && !dup && total === exp.length, `${label}: ${out.length}/${exp.length} rows, ${pages} pages, total ${total}, order ${same ? "identical" : "DIFFERENT"}${dup ? ", DUPLICATES" : ""}`);
  };
  const newest = (a, b) => b.created_at - a.created_at;
  await cmp("all leads, newest first", "sort_by=created_at&sort_order=desc", () => true, newest);
  for (const s of ["new", "contacted", "site_visit", "negotiation", "booked", "lost"]) await cmp(`status=${s}`, `status=${s}`, (l) => l.st === s, newest);
  const asha = ag.filter((a) => a.name === "Asha").map((a) => a.id);
  await cmp("agent filter by name (2 agents named Asha)", `assigned_to_ids=${asha.join(",")}`, (l) => asha.includes(l.assigned), newest);
  await cmp("status=booked + agent Asha", `status=booked&assigned_to_ids=${asha.join(",")}`, (l) => l.st === "booked" && asha.includes(l.assigned), newest);
  const q = "mango";
  await cmp(`search "${q}" (name/phone/project only)`, `search=${q}&search_fields=basic`, (l) => l.name.toLowerCase().includes(q) || l.phone.includes(q) || (l.project ?? "").toLowerCase().includes(q), newest);
  await cmp(`search "00012" (phone digits)`, `search=00012&search_fields=basic`, (l) => l.name.toLowerCase().includes("00012") || l.phone.includes("00012") || (l.project ?? "").toLowerCase().includes("00012"), newest);
  // follow-up buckets exactly as the old getters, boundaries at the client's local midnight
  const now = new Date(); const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()); const tomorrow = new Date(today.getTime() + 864e5);
  const open = (l) => l.next_follow_up && l.st !== "booked" && l.st !== "lost";
  const fu = (a, b) => a.next_follow_up - b.next_follow_up || (a.id < b.id ? -1 : 1);
  await cmp("follow-ups overdue", `openFollowUps=true&nextFollowUpBefore=${encodeURIComponent(today.toISOString())}&sort_by=next_follow_up&sort_order=asc`, (l) => open(l) && l.next_follow_up < today, fu);
  await cmp("follow-ups today", `openFollowUps=true&nextFollowUpFrom=${encodeURIComponent(today.toISOString())}&nextFollowUpBefore=${encodeURIComponent(tomorrow.toISOString())}&sort_by=next_follow_up&sort_order=asc`, (l) => open(l) && l.next_follow_up >= today && l.next_follow_up < tomorrow, fu);
  await cmp("follow-ups upcoming", `openFollowUps=true&nextFollowUpFrom=${encodeURIComponent(tomorrow.toISOString())}&sort_by=next_follow_up&sort_order=asc`, (l) => open(l) && l.next_follow_up >= tomorrow, fu);

  // ---- detail by id, notes included; unknown / malformed ids
  const one = all[5]; const d = await get(`/api/sales/leads/${one.id}`);
  ok(d.success && d.data.id === one.id && Array.isArray(d.data.notes) && d.data.notes.length === notes.filter((n) => n.lead_id === one.id).length && "assigned_to_name" in d.data, "GET /leads/:id returns the lead with notes and agent name");
  ok((await fetch(`${API}/api/sales/leads/00000000-0000-4000-8000-000000000000`, { headers: H })).status === 404 && (await fetch(`${API}/api/sales/leads/not-a-uuid`, { headers: H })).status === 404, "unknown or malformed id gives 404");
  ok((await fetch(`${API}/api/sales/leads?status=new&nextFollowUpFrom=garbage`, { headers: H })).status === 400, "bad date filter gives 400");
  // ---- tenant isolation: the new endpoints from another tenant's token see none of these leads
  const other = (await db.query("select id from public.admin_users where tenant_schema='impacgo_farmlands' and is_employee=false limit 1")).rows[0].id;
  const H2 = { Authorization: "Bearer " + jwt.sign({ id: other, role: "super_admin", is_employee: false, tenant_schema: "impacgo_farmlands", email: "x@example.invalid" }, env.JWT_SECRET, { expiresIn: "1h" }), "x-cache-bypass": "1" };
  const s2 = (await (await fetch(API + "/api/sales/leads/summary", { headers: H2 })).json()).data;
  const realCount = (await db.query("select count(*)::int n from impacgo_farmlands.sales_leads")).rows[0].n;
  ok(s2.total === realCount && s2.total !== all.length, `other tenant's summary shows its own ${s2.total} leads (not ${all.length})`);
  ok((await fetch(`${API}/api/sales/leads/${one.id}`, { headers: H2 })).status === 404, "a lead id from another tenant is not readable");
  // ---- performance: summary + first page on 2,400 leads
  const t0 = performance.now(); for (let i = 0; i < 20; i++) await get("/api/sales/leads/summary"); const tS = (performance.now() - t0) / 20;
  const t1 = performance.now(); for (let i = 0; i < 20; i++) await get("/api/sales/leads?limit=50&cursor=start"); const tP = (performance.now() - t1) / 20;
  console.log(`timing: summary ${tS.toFixed(0)} ms, first page of 50 ${tP.toFixed(0)} ms (includes ~40 ms network to the remote DB)`);
} catch (e) { console.log("ERROR", e.message); fail++; }
finally { await cleanup(); }
console.log(fail ? `FAILED ${fail}` : "ALL PASS");
