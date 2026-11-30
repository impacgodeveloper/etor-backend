import pg from "pg";
import dotenv from "dotenv";
import { SchemaClient } from "../utils/queryBuilder.js";

dotenv.config();

if (!process.env.DATABASE_URL) {
  throw new Error("Missing DATABASE_URL in .env file");
}

const { Pool } = pg;

// Keep DATE columns as 'YYYY-MM-DD'; parsing them into JS Dates shifts them
// through the server's timezone and can move the day.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

// Upper bound for any single API query (milliseconds). Protects the shared pool from a runaway query holding a
// connection forever. 0 disables it. The export worker sets its own, longer, per-connection timeout.
const statementTimeoutMs = Number.parseInt(process.env.DB_STATEMENT_TIMEOUT_MS ?? "30000", 10);

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  ...(Number.isFinite(statementTimeoutMs) && statementTimeoutMs > 0 ? { statement_timeout: statementTimeoutMs } : {}),
});

pool.on("error", (err) => {
  console.error("[DB] Unexpected pool error:", err.message);
});

// Primary database client — exposes .from() and .schema() to match
// the Supabase JS client API used throughout all controllers.
export const supabase = new SchemaClient(pool, "public");
export default supabase;
