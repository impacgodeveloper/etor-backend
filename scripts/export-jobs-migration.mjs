#!/usr/bin/env node
// Creates (or rolls back) the per-tenant export_jobs tables.
//
//   node scripts/export-jobs-migration.mjs                       dry run: lists what it WOULD do (default)
//   node scripts/export-jobs-migration.mjs --apply               run database/migrations/20261128_export_jobs_up.sql
//   node scripts/export-jobs-migration.mjs --direction=down --apply     ROLLBACK (drops export job history tables)
//
// Safety: refuses to run against a database whose name contains "prod" unless --allow-production is passed
// (do not pass it without explicit written approval). Uses DATABASE_URL from .env; never prints it.
import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "package.json"));
const pg = require("pg");
const dotenv = require("dotenv");
dotenv.config({ path: path.join(ROOT, ".env") });

const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");
const down = [...args].some((a) => a === "--direction=down");
const file = path.join(ROOT, "database", "migrations", down ? "20261128_export_jobs_down.sql" : "20261128_export_jobs_up.sql");
const sql = fs.readFileSync(file, "utf8");

// same SSL rule as src/config/supabase.js
const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false });
await db.connect();
const name = (await db.query("select current_database() d")).rows[0].d;
console.log(`database: ${name} | direction: ${down ? "down" : "up"} | mode: ${apply ? "APPLY" : "dry run"}`);
if (/prod/i.test(name) && !args.has("--allow-production")) {
  console.error("Refusing to run against a production database (name contains 'prod'). Needs explicit approval and --allow-production.");
  process.exit(2);
}
const tenants = (await db.query("select table_schema s from information_schema.tables where table_name='payments' and table_schema<>'public' and table_type='BASE TABLE' order by 1")).rows.map((r) => r.s);
const has = (await db.query("select table_schema s from information_schema.tables where table_name='export_jobs' order by 1")).rows.map((r) => r.s);
console.log("tenant schemas:", tenants.join(", ") || "(none)");
console.log("schemas that already have export_jobs:", has.join(", ") || "(none)");
if (!apply) { console.log(`\nDry run. Would execute ${path.basename(file)}. Re-run with --apply.`); await db.end(); process.exit(0); }
await db.query("BEGIN");
try { await db.query(sql); await db.query("COMMIT"); } catch (e) { await db.query("ROLLBACK"); console.error("failed, rolled back:", e.message); process.exit(1); }
const after = (await db.query("select table_schema s from information_schema.tables where table_name='export_jobs' order by 1")).rows.map((r) => r.s);
console.log("schemas that now have export_jobs:", after.join(", ") || "(none)");
await db.end();
