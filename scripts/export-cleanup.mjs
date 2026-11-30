#!/usr/bin/env node
// Retention sweep for generated export files.
//   node scripts/export-cleanup.mjs            dry run (default): reports what WOULD be removed
//   node scripts/export-cleanup.mjs --apply    removes expired files, marks their jobs 'expired', removes stale .part files
// Automatic deletion is separate and OFF by default (EXPORT_AUTO_DELETE=false). Use --apply only after the
// retention policy is approved.
import "dotenv/config";
import { createWorkerRuntime } from "../src/exports/runtime.js";
import { runExportCleanup } from "../src/exports/cleanup.js";

const apply = process.argv.includes("--apply");
const { cfg, pool, storage } = await createWorkerRuntime();
const report = await runExportCleanup({ pool, cfg, storage, apply });
console.log(JSON.stringify(report, null, 2));
await pool.end();
process.exit(0);
