#!/usr/bin/env node
// Composite indexes for cursor (keyset) pagination.
//
//   node scripts/cursor-indexes.mjs                       dry run: prints what it WOULD do (default)
//   node scripts/cursor-indexes.mjs --apply               create the Tier 1 indexes
//   node scripts/cursor-indexes.mjs --tier=2 --apply      create only the optional Tier 2 indexes (--tier=all for both)
//   node scripts/cursor-indexes.mjs --direction=down --apply     ROLLBACK (drops exactly these indexes)
//   node scripts/cursor-indexes.mjs --schemas=etorgroup,public   only these schemas
//   node scripts/cursor-indexes.mjs --emit-sql            (re)generate database/migrations/*cursor_pagination*.sql
//
// Why per schema: FarmYieldIQ is schema-per-tenant. Every tenant schema has its own copy of each table, and new
// tenants are cloned from the public.<table> templates with CREATE TABLE ... (LIKE ... INCLUDING ALL), which
// copies indexes. So the indexes go on every tenant schema AND on `public` (so tenants created later inherit them).
//
// Safety:
//  * CREATE/DROP INDEX CONCURRENTLY: no long table locks, but it cannot run inside a transaction, so every
//    statement is sent on its own (autocommit). An interrupted build leaves an INVALID index; this script drops
//    invalid leftovers before re-creating.
//  * Refuses to run against a database whose name contains "prod" unless --allow-production is given. Do not use
//    that flag without explicit written approval.
//  * Idempotent (IF NOT EXISTS / IF EXISTS). The rollback only drops the indexes created here, nothing else.
//  * Does NOT drop the older single-column indexes that the new ones supersede (see the index report); that is a
//    separate, optional clean-up decided after monitoring.
import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "package.json"));

// name, table, columns, tier. Tier 1 = measured large wins on the tables that grow fastest. Tier 2 = optional.
export const INDEXES = [
  // ---- Tier 1
  ["ix_plots_created_id",                 "plots",              "created_at DESC, id DESC", 1],
  ["ix_plots_assigned_created_id",        "plots",              "assigned_user_id, created_at DESC, id DESC", 1],
  ["ix_payments_date_id",                 "payments",            "date DESC, id DESC", 1],
  ["ix_payments_user_date_id",            "payments",            "user_id, date DESC, id DESC", 1],
  ["ix_notifications_partner_created_id", "notifications",       "partner_id, created_at DESC, id DESC", 1],
  ["ix_documents_upload_id",              "documents",           "upload_date DESC, id DESC", 1],
  ["ix_documents_user_upload_id",         "documents",           "related_user_id, upload_date DESC, id DESC", 1],
  ["ix_support_messages_partner_created_id", "support_messages", "partner_id, created_at DESC, id DESC", 1],
  ["ix_partners_created_id",              "partners",            "created_at DESC, id DESC", 1],
  ["ix_cows_created_id",                  "cows",                "created_at DESC, id DESC", 1],
  ["ix_cows_assigned_created_id",         "cows",                "assigned_user_id, created_at DESC, id DESC", 1],
  ["ix_sales_leads_created_id",           "sales_leads",         "created_at DESC, id DESC", 1],
  ["ix_sales_leads_assigned_created_id",  "sales_leads",         "assigned_to_id, created_at DESC, id DESC", 1],
  // ---- Tier 2 (optional)
  ["ix_sales_bookings_booked_id",         "sales_bookings",      "booked_at DESC, id DESC", 2],
  ["ix_visit_schedules_created_id",       "visit_schedules",     "created_at DESC, id DESC", 2],
  ["ix_visit_schedules_partner_visit_id", "visit_schedules",     "partner_id, visit_date DESC, id DESC", 2],
  ["ix_ownership_transfers_created_id",   "ownership_transfers", "created_at DESC, id DESC", 2],
  ["ix_ownership_transfers_partner_created_id", "ownership_transfers", "from_partner_id, created_at DESC, id DESC", 2],
  ["ix_travel_expenses_created_id",       "travel_expenses",     "created_at DESC, id DESC", 2],
  ["ix_travel_expenses_employee_created_id", "travel_expenses",  "employee_id, created_at DESC, id DESC", 2],
  // ---- Tier 3: lookups on hot paths (login, uniqueness check, 60-second trial watcher). Measured; recommended.
  //      A plain index on email cannot serve `lower(email) = $1`, which is what the login code runs.
  ["ix_admin_users_email_lower",          "admin_users",         "lower(email)", 3],
  ["ix_employee_accounts_email_lower",    "employee_accounts",   "lower(email)", 3],
  ["ix_employee_accounts_contact_email_lower", "employee_accounts", "lower(contact_email)", 3],
  ["ix_admin_users_trial_ends_unsub",     "admin_users",         "trial_ends_at", 3, "NOT COALESCE(is_subscribed, false)"],
  // ---- Tier 4: CONDITIONAL. Real gains but only for specific usage patterns, or a notable write cost.
  //      Never included in --tier=all; request with --tier=4 after reading the index report.
  ["ix_payments_plot_date_id",            "payments",            "plot_id, date DESC, id DESC", 4],
  ["ix_plots_status_created_id",          "plots",               "status, created_at DESC, id DESC", 4],
  ["ix_plots_layout_created_id",          "plots",               "layout_id, created_at DESC, id DESC", 4],
  ["ix_plots_block_created_id",           "plots",               "block_id, created_at DESC, id DESC", 4],
];

const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;
const createSql = (schema, [name, table, cols, , where]) => `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${qi(schema)}.${table} (${cols})${where ? ` WHERE ${where}` : ""}`;
const dropSql = (schema, [name]) => `DROP INDEX CONCURRENTLY IF EXISTS ${qi(schema)}.${name}`;

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => (args.find((a) => a.startsWith(`--${n}=`)) || "").split("=")[1] ?? d;

// ---- SQL files for DBAs who prefer psql: \set schema etorgroup  then  \i file ----
if (flag("emit-sql")) {
  const dir = path.join(ROOT, "database", "migrations");
  const header = (what, tier) => `-- ${what} (tier ${tier}). FarmYieldIQ index migration.\n-- Generated by scripts/cursor-indexes.mjs - edit the INDEXES list there, not this file.\n-- Run once per tenant schema AND once for public (new tenants inherit public's indexes). Tables that do not exist in a schema\n-- (e.g. admin_users outside public) are skipped by the Node runner; with plain psql, run those statements on public only.\n--     psql "$DATABASE_URL" -v schema=etorgroup -f <this file>\n-- CONCURRENTLY cannot run inside a transaction: do not wrap in BEGIN/COMMIT and do not use psql --single-transaction.\n\n`;
  for (const tier of [1, 2, 3, 4]) {
    const list = INDEXES.filter((i) => i[3] === tier);
    const stem = tier <= 2 ? "20261127_cursor_pagination_indexes" : "20261127_lookup_indexes";
    fs.writeFileSync(path.join(dir, `${stem}_tier${tier}_up.sql`),
      header("UP", tier) + list.map((i) => `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${i[0]}\n  ON :"schema".${i[1]} (${i[2]})${i[4] ? `\n  WHERE ${i[4]}` : ""};\n`).join("\n"));
    fs.writeFileSync(path.join(dir, `${stem}_tier${tier}_down.sql`),
      header("ROLLBACK", tier) + list.map((i) => `DROP INDEX CONCURRENTLY IF EXISTS :"schema".${i[0]};\n`).join("\n"));
  }
  console.log("wrote 8 SQL files into database/migrations/");
  process.exit(0);
}

const tierOpt = opt("tier", "1"); // 1 (default) | 2 | 3 | 4 (conditional) | all (= tiers 1, 2 and 3; never 4)
const wanted = INDEXES.filter((i) => (tierOpt === "all" ? i[3] <= 3 : i[3] === Number(tierOpt)));
const down = opt("direction", "up") === "down";
const apply = flag("apply");

const pg = require("pg");
const dotenv = require("dotenv");
const env = dotenv.parse(fs.readFileSync(path.join(ROOT, ".env")));
const url = process.env.DATABASE_URL || env.DATABASE_URL;
// Production guard #1: judged from the connection string BEFORE any connection is made.
const urlDb = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
if (/prod/i.test(urlDb) && !flag("allow-production")) {
  console.error(`REFUSING: "${urlDb}" looks like a production database. Production changes need explicit written approval (then add --allow-production).`);
  process.exit(2);
}
const db = new pg.Client({ connectionString: url, ssl: false, application_name: "cursor-indexes" });
await db.connect();
const dbName = (await db.query("select current_database() d")).rows[0].d;
console.log(`database: ${dbName} | direction: ${down ? "DOWN (rollback)" : "UP"} | tier(s): ${tierOpt} | mode: ${apply ? "APPLY" : "dry run"}`);
if (/prod/i.test(dbName) && !flag("allow-production")) {
  console.error("REFUSING: this looks like a production database. Production changes need explicit written approval (then add --allow-production).");
  process.exit(2);
}
await db.query("set lock_timeout = '5s'"); // never queue behind a long transaction and block other queries

let schemas = ["public", ...(await db.query("select distinct tenant_schema s from public.admin_users where tenant_schema is not null order by 1")).rows.map((r) => r.s)];
const only = opt("schemas", "");
if (only) schemas = schemas.filter((s) => only.split(",").includes(s));
let done = 0, skipped = 0, failed = 0;
for (const schema of schemas) {
  const exists = (await db.query("select 1 from pg_namespace where nspname = $1", [schema])).rows.length > 0;
  if (!exists) { console.log(`  [skip] schema ${schema} does not exist`); continue; }
  for (const def of wanted) {
    const [name, table] = def;
    const hasTable = (await db.query("select to_regclass($1) r", [`${qi(schema)}.${table}`])).rows[0].r !== null;
    if (!hasTable) { skipped++; continue; }
    const sql = down ? dropSql(schema, def) : createSql(schema, def);
    if (!apply) { console.log(`  ${sql};`); done++; continue; }
    try {
      if (!down) { // drop an INVALID leftover from an interrupted earlier build, then (re)create
        const bad = await db.query(`select 1 from pg_index i join pg_class c on c.oid=i.indexrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname=$1 and c.relname=$2 and not i.indisvalid`, [schema, name]);
        if (bad.rows.length) { console.log(`  [repair] dropping invalid ${schema}.${name}`); await db.query(dropSql(schema, def)); }
      }
      const t0 = Date.now();
      await db.query(sql);
      done++;
      console.log(`  ok ${schema}.${name} (${Date.now() - t0} ms)`);
    } catch (e) { failed++; console.error(`  FAILED ${schema}.${name}: ${e.message}`); }
  }
}
console.log(`${apply ? "applied" : "would run"}: ${done} statement(s), skipped (table missing): ${skipped}, failed: ${failed}`);
await db.end();
process.exit(failed ? 1 : 0);
