import { recordQuery } from "../monitoring/metrics.js";
// Supabase-compatible query builder on top of node-postgres (pg).
// Implements the subset of the Supabase JS client API that this project uses,
// so all existing controllers work without modification.

const fkCache = new Map();

async function lookupReverseFk(client, schema, childTable, parentTable) {
  const key = `${schema}|${childTable}→${parentTable}`;
  if (fkCache.has(key)) return fkCache.get(key);

  const { rows } = await client.query(
    `SELECT kcu.column_name AS fk_col
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON tc.constraint_name = kcu.constraint_name
       AND tc.table_schema = kcu.table_schema
     JOIN information_schema.referential_constraints rc
       ON tc.constraint_name = rc.constraint_name
     JOIN information_schema.key_column_usage ccu
       ON rc.unique_constraint_name = ccu.constraint_name
     WHERE tc.constraint_type = 'FOREIGN KEY'
       AND tc.table_schema = $1
       AND tc.table_name = $2
       AND ccu.table_name = $3
     LIMIT 1`,
    [schema, childTable, parentTable]
  );

  const col = rows[0]?.fk_col ?? null;
  fkCache.set(key, col);
  return col;
}

// node-postgres serializes a bare JS array/object as a Postgres array
// literal or "[object Object]", not JSON text — so it must be JSON-encoded
// ourselves before going into a json/jsonb column. Supabase-js didn't need
// this because it sent real JSON over HTTP/PostgREST instead of wire params.
// Dates and Buffers are left alone since pg already serializes those correctly.
function toSqlValue(v) {
  if (v !== null && typeof v === "object" && !(v instanceof Date) && !Buffer.isBuffer(v)) {
    return JSON.stringify(v);
  }
  return v;
}

// Split a string by commas that are not inside parentheses.
function splitTopLevel(str) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= str.length; i++) {
    const ch = str[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if ((ch === "," || i === str.length) && depth === 0) {
      const p = str.slice(start, i).trim();
      if (p) parts.push(p);
      start = i + 1;
    }
  }
  return parts;
}

// Parse a Supabase-style select string into components.
// Returns { mainCols, forwardJoins, reverseJoins }
//   forwardJoins: alias:fk_col(cols)  → join referenced table via FK on current table
//   reverseJoins: table(cols)         → join child table whose FK points back here
function parseSelect(str) {
  const forwardJoins = [];
  const reverseJoins = [];
  const mainParts = [];

  if (!str || str === "*") {
    return { mainCols: "main.*", forwardJoins, reverseJoins };
  }

  for (const part of splitTopLevel(str)) {
    // Forward FK: alias:fk_col(cols)
    const fwdMatch = part.match(/^(\w+):(\w+)\(([^)]*)\)$/);
    if (fwdMatch) {
      forwardJoins.push({
        alias: fwdMatch[1],
        fkCol: fwdMatch[2],
        refTable: fwdMatch[1], // alias == referenced table name in PostgREST
        cols: fwdMatch[3].trim(),
      });
      continue;
    }

    // Reverse FK (has-many): table(cols)
    const revMatch = part.match(/^(\w+)\(([^)]*)\)$/);
    if (revMatch) {
      reverseJoins.push({ table: revMatch[1], cols: revMatch[2].trim() });
      continue;
    }

    // Column alias: new_name:actual_col
    const colAlias = part.match(/^(\w+):(\w+)$/);
    if (colAlias) {
      mainParts.push(`main."${colAlias[2]}" AS "${colAlias[1]}"`);
      continue;
    }

    mainParts.push(part === "*" ? "main.*" : `main."${part}"`);
  }

  return {
    mainCols: mainParts.length ? mainParts.join(", ") : "main.*",
    forwardJoins,
    reverseJoins,
  };
}

// The Postgres server is shared with other projects; when it is at its
// connection limit (SQLSTATE 53300) wait briefly instead of failing the request.
const connectWithRetry = async (pool, delays = [250, 750, 1500]) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await pool.connect();
    } catch (err) {
      if (err.code !== "53300" || attempt >= delays.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
};

// Keyset ("rows strictly after (value, id)") predicate, shared by the query builder and by raw-SQL
// pagination (utils/pagination.js paginateSql). Pure function: returns SQL text containing only $n
// placeholders plus the values for them, numbered from `startIdx`; column names and cast types must come
// from trusted server-side configuration, never from user input.
export function buildKeysetClause(f, startIdx) {
  let idx = startIdx;
  const values = [];
  const c = '"' + f.col + '"', i = '"' + f.idCol + '"';
  const op = f.asc ? ">" : "<";
  const sameCol = f.col === f.idCol; // sorting by the unique column itself
  let sql;
  if (f.value === null || f.value === undefined) {
    // cursor row had a NULL sort value
    const pi = "$" + idx++;
    values.push(f.id);
    sql = f.asc
      ? `(${c} IS NULL AND ${i} > ${pi}::${f.idType})`
      : `((${c} IS NULL AND ${i} < ${pi}::${f.idType}) OR ${c} IS NOT NULL)`;
  } else if (sameCol) {
    const pv = "$" + idx++;
    values.push(f.value);
    sql = `${c} ${op} ${pv}::${f.colType}`;
  } else {
    const pv = "$" + idx++, pi = "$" + idx++;
    values.push(f.value, f.id);
    const tuple = `(${c}, ${i}) ${op} (${pv}::${f.colType}, ${pi}::${f.idType})`;
    // ASC puts NULLs last, so they still lie after the cursor; DESC puts them first (already passed)
    sql = f.asc && f.nullable ? `(${tuple} OR ${c} IS NULL)` : tuple;
  }
  return { sql, values, nextIdx: idx };
}

class QueryBuilder {
  constructor(pool, schema) {
    this._pool = pool;
    this._schema = schema;
    this._table = null;
    this._selectStr = "*";
    this._countQuery = false;
    this._filters = [];
    this._op = "SELECT";
    this._insertRows = null;
    this._updateData = null;
    this._orderCol = null;
    this._orderAsc = true;
    this._orderThen = [];
    this._cursorTextCol = null;
    this._limitVal = null;
    this._offsetVal = null;
    this._single = false;
    this._maybeSingle = false;
    this._upsertOpts = null;
  }

  from(table) {
    this._table = table;
    return this;
  }

  select(cols = "*", opts = null) {
    // .select() called after a mutation just signals "return rows" — we always RETURNING * anyway.
    if (this._op === "SELECT") {
      this._selectStr = cols;
      if (opts?.head === true) this._countQuery = true;
    }
    return this;
  }

  eq(col, val) {
    if (val === null || val === undefined) {
      this._filters.push({ type: "null", col, not: false });
    } else {
      this._filters.push({ type: "eq", col, val });
    }
    return this;
  }

  neq(col, val) {
    this._filters.push({ type: "neq", col, val });
    return this;
  }

  gt(col, val) {
    this._filters.push({ type: "gt", col, val });
    return this;
  }

  gte(col, val) {
    this._filters.push({ type: "gte", col, val });
    return this;
  }

  lt(col, val) {
    this._filters.push({ type: "lt", col, val });
    return this;
  }

  lte(col, val) {
    this._filters.push({ type: "lte", col, val });
    return this;
  }

  is(col, val) {
    if (val === null) {
      this._filters.push({ type: "null", col, not: false });
    } else {
      this._filters.push({ type: "eq", col, val });
    }
    return this;
  }

  not(col, op, val) {
    if (op === "is" && val === null) {
      this._filters.push({ type: "null", col, not: true });
    } else {
      this._filters.push({ type: "not", col, op, val });
    }
    return this;
  }

  in(col, vals) {
    this._filters.push({ type: "in", col, vals });
    return this;
  }

  // Lead-style status compared the way the Flutter app normalises it: trimmed and lower-cased; "converted" and
  // "closed" count as "booked"; NULL or any unknown value counts as "new". `vals` are normalised statuses;
  // negate=true means NOT IN. The column name must come from trusted server code, values are bound parameters.
  normalizedStatus(col, vals, negate = false) {
    this._filters.push({ type: "nstatus", col, vals, negate });
    return this;
  }

  like(col, pat) {
    this._filters.push({ type: "like", col, val: pat });
    return this;
  }

  ilike(col, pat) {
    this._filters.push({ type: "ilike", col, val: pat });
    return this;
  }

  order(col, { ascending = true } = {}) {
    this._orderCol = col;
    this._orderAsc = ascending;
    return this;
  }

  // Secondary sort key(s) after order(); used as a unique tie-breaker so that
  // pages never overlap or skip rows when the primary column has duplicates.
  thenOrder(col, { ascending = true } = {}) {
    this._orderThen.push({ col, asc: ascending });
    return this;
  }

  // Case-insensitive partial match of `term` against any of `cols` (text columns).
  // LIKE wildcards in the user's term are escaped, and the value is a bound parameter.
  search(cols, term) {
    const t = String(term ?? "").trim();
    if (t && Array.isArray(cols) && cols.length) {
      this._filters.push({ type: "search", cols, val: "%" + t.replace(/[\\%_]/g, "\\$&") + "%" });
    }
    return this;
  }

  // Keyset (cursor) predicate: "rows strictly after (value, id) in the current sort order".
  //   col/colType   sort column and its SQL type (e.g. "timestamp with time zone")
  //   idCol/idType  unique tie-breaker column and type
  //   asc           sort direction (the tie-breaker follows the same direction)
  //   nullable      the sort column can be NULL. PostgreSQL's default null ordering is used
  //                 (NULLs last for ASC, first for DESC) so cursor mode orders exactly like offset mode.
  //   value         exact text of the previous row's sort value, or null when that value was NULL
  // Both columns are compared as a row ("c","id") > ($1,$2), which PostgreSQL can answer with a
  // single index range scan (no OFFSET, cost independent of depth).
  keyset({ col, colType, idCol = "id", idType = "uuid", asc, nullable = false, value, id }) {
    this._filters.push({ type: "keyset", col, colType, idCol, idType, asc, nullable, value, id });
    return this;
  }

  // Also return the exact database text of a column as "__cursor_t" (used to build cursors
  // without losing microsecond / numeric precision in JavaScript).
  cursorText(col) {
    this._cursorTextCol = col;
    return this;
  }

  limit(n) {
    this._limitVal = n;
    return this;
  }

  range(from, to) {
    this._offsetVal = from;
    this._limitVal = to - from + 1;
    return this;
  }

  single() {
    this._single = true;
    return this;
  }

  maybeSingle() {
    this._maybeSingle = true;
    return this;
  }

  // No-op — kept for API compatibility
  returns() {
    return this;
  }

  insert(rows) {
    this._op = "INSERT";
    this._insertRows = Array.isArray(rows) ? rows : [rows];
    return this;
  }

  upsert(rows, opts = {}) {
    this._op = "UPSERT";
    this._insertRows = Array.isArray(rows) ? rows : [rows];
    this._upsertOpts = opts;
    return this;
  }

  update(data) {
    this._op = "UPDATE";
    this._updateData = data;
    return this;
  }

  delete() {
    this._op = "DELETE";
    return this;
  }

  // Build parameterised WHERE clause starting at $startIdx.
  // Returns { sql: " WHERE ...", values: [] }
  _buildWhere(startIdx) {
    const clauses = [];
    const values = [];
    let idx = startIdx;

    for (const f of this._filters) {
      const qc = `"${f.col}"`;
      switch (f.type) {
        case "eq":
          clauses.push(`${qc} = $${idx++}`);
          values.push(f.val);
          break;
        case "neq":
          clauses.push(`${qc} != $${idx++}`);
          values.push(f.val);
          break;
        case "gt":
          clauses.push(`${qc} > $${idx++}`);
          values.push(f.val);
          break;
        case "gte":
          clauses.push(`${qc} >= $${idx++}`);
          values.push(f.val);
          break;
        case "lt":
          clauses.push(`${qc} < $${idx++}`);
          values.push(f.val);
          break;
        case "lte":
          clauses.push(`${qc} <= $${idx++}`);
          values.push(f.val);
          break;
        case "null":
          clauses.push(`${qc} IS ${f.not ? "NOT " : ""}NULL`);
          break;
        case "in": {
          if (!f.vals || f.vals.length === 0) {
            clauses.push("FALSE"); // IN () is always false
          } else {
            const ph = f.vals.map(() => `$${idx++}`).join(", ");
            clauses.push(`${qc} IN (${ph})`);
            values.push(...f.vals);
          }
          break;
        }
        case "nstatus": {
          const norm =
            `(CASE WHEN lower(btrim(${qc})) IN ('new','contacted','site_visit','negotiation','booked','lost') THEN lower(btrim(${qc})) ` +
            `WHEN lower(btrim(${qc})) IN ('converted','closed') THEN 'booked' ELSE 'new' END)`;
          if (!f.vals || f.vals.length === 0) {
            clauses.push(f.negate ? "TRUE" : "FALSE");
          } else {
            const ph = f.vals.map(() => `$${idx++}`).join(", ");
            clauses.push(`${norm} ${f.negate ? "NOT IN" : "IN"} (${ph})`);
            values.push(...f.vals);
          }
          break;
        }
        case "like":
          clauses.push(`${qc} LIKE $${idx++}`);
          values.push(f.val);
          break;
        case "ilike":
          clauses.push(`${qc} ILIKE $${idx++}`);
          values.push(f.val);
          break;
        case "keyset": {
          const built = buildKeysetClause(f, idx);
          idx = built.nextIdx;
          values.push(...built.values);
          clauses.push(built.sql);
          break;
        }
        case "search": {
          const ph = "$" + idx++;
          clauses.push("(" + f.cols.map((c) => `"${c}" ILIKE ${ph}`).join(" OR ") + ")");
          values.push(f.val);
          break;
        }
        case "not":
          if (f.op === "is" && f.val === null) {
            clauses.push(`${qc} IS NOT NULL`);
          } else {
            clauses.push(`NOT (${qc} ${f.op.toUpperCase()} $${idx++})`);
            values.push(f.val);
          }
          break;
      }
    }

    return {
      sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "",
      values,
    };
  }

  _formatResult(rows) {
    if (this._single) {
      if (rows.length === 0) {
        return { data: null, error: { message: "No rows found", code: "PGRST116" } };
      }
      return { data: rows[0], error: null };
    }
    if (this._maybeSingle) {
      return { data: rows[0] ?? null, error: null };
    }
    return { data: rows, error: null };
  }

  then(resolve, reject) {
    return this._execute().then(resolve, reject);
  }

  catch(reject) {
    return this.then(undefined, reject);
  }

  finally(onFinally) {
    return this._execute().finally(onFinally);
  }

  async _execute() {
    const t0 = performance.now();
    let failed = false;
    const client = await connectWithRetry(this._pool);
    try {
      // Set schema search path for this connection so unqualified names resolve correctly.
      // A pooled connection remembers which schema this builder last set on it (client.__fyiqSchema), so a
      // repeat request for the same tenant skips the extra round trip. The tag is cleared on any failure and by
      // code that RESETs search_path (exports); a connection that was never tagged always gets the SET.
      if (client.__fyiqSchema !== this._schema) {
        client.__fyiqSchema = undefined;
        await client.query(`SET search_path TO "${this._schema}", public`);
        client.__fyiqSchema = this._schema;
      }

      const fullTable = `"${this._schema}"."${this._table}"`;

      if (this._op === "SELECT") return await this._execSelect(client, fullTable);
      if (this._op === "INSERT") return await this._execInsert(client, fullTable);
      if (this._op === "UPSERT") return await this._execUpsert(client, fullTable);
      if (this._op === "UPDATE") return await this._execUpdate(client, fullTable);
      if (this._op === "DELETE") return await this._execDelete(client, fullTable);

      return { data: null, error: { message: "Unknown operation" } };
    } catch (err) {
      failed = true;
      client.__fyiqSchema = undefined; // unknown connection state after an error: set the schema again next time
      console.error(`[DB] ${this._op} "${this._table}" error:`, err.message);
      return { data: null, error: { message: err.message, code: err.code } };
    } finally {
      client.release();
      recordQuery({ op: this._op, table: this._table, ms: performance.now() - t0, error: failed });
    }
  }

  async _execSelect(client, fullTable) {
    const schema = this._schema;
    const table = this._table;

    // COUNT query
    if (this._countQuery) {
      const { sql: where, values } = this._buildWhere(1);
      const result = await client.query(
        `SELECT COUNT(*)::int AS count FROM ${fullTable}${where}`,
        values
      );
      return { count: result.rows[0].count, error: null };
    }

    const { mainCols, forwardJoins, reverseJoins } = parseSelect(this._selectStr);
    const { sql: where, values } = this._buildWhere(1);

    // Build subquery expressions for forward FK joins (many-to-one).
    // e.g. partners:partner_id(name,email) → scalar subquery returning JSON object
    const fwdExprs = forwardJoins.map((fj) => {
      const colExpr =
        fj.cols === "*"
          ? `to_json(fj_${fj.alias}.*)`
          : `json_build_object(${fj.cols
              .split(",")
              .map((c) => c.trim())
              .map((c) => `'${c}', fj_${fj.alias}."${c}"`)
              .join(", ")})`;
      return (
        `(SELECT ${colExpr} FROM "${schema}"."${fj.refTable}" fj_${fj.alias} ` +
        `WHERE fj_${fj.alias}.id = main."${fj.fkCol}" LIMIT 1) AS "${fj.alias}"`
      );
    });

    // Build subquery expressions for reverse FK joins (one-to-many).
    // e.g. blocks(*) → array subquery; FK column discovered from information_schema.
    const revExprs = [];
    for (const rj of reverseJoins) {
      const fkCol = await lookupReverseFk(client, schema, rj.table, table);
      if (!fkCol) {
        console.warn(
          `[DB] No FK found from "${schema}"."${rj.table}" → "${table}" — skipping join`
        );
        continue;
      }
      const colExpr =
        rj.cols === "*"
          ? `rj_${rj.table}.*`
          : rj.cols
              .split(",")
              .map((c) => c.trim())
              .map((c) => `rj_${rj.table}."${c}"`)
              .join(", ");
      revExprs.push(
        `COALESCE((SELECT json_agg(rj_${rj.table}.*) FROM "${schema}"."${rj.table}" rj_${rj.table} ` +
          `WHERE rj_${rj.table}."${fkCol}" = main.id), '[]'::json) AS "${rj.table}"`
      );
    }

    const cursorExpr = this._cursorTextCol ? [`main."${this._cursorTextCol}"::text AS "__cursor_t"`] : [];
    const allCols = [mainCols, ...fwdExprs, ...revExprs, ...cursorExpr].join(", ");
    let sql = `SELECT ${allCols} FROM ${fullTable} main${where}`;
    if (this._orderCol) {
      const keys = [{ col: this._orderCol, asc: this._orderAsc }, ...this._orderThen];
      sql += " ORDER BY " + keys.map((k) => `main."${k.col}" ${k.asc ? "ASC" : "DESC"}`).join(", ");
    }
    if (this._single || this._maybeSingle) sql += " LIMIT 1";
    else if (this._limitVal) sql += ` LIMIT ${this._limitVal}`;
    if (this._offsetVal) sql += ` OFFSET ${this._offsetVal}`;

    const result = await client.query(sql, values);
    return this._formatResult(result.rows);
  }

  async _execInsert(client, fullTable) {
    const rows = this._insertRows;
    if (!rows?.length) return { data: [], error: null };

    const keys = Object.keys(rows[0]);
    const cols = keys.map((k) => `"${k}"`).join(", ");
    let idx = 1;
    const rowPh = rows
      .map((row) => `(${keys.map(() => `$${idx++}`).join(", ")})`)
      .join(", ");
    const values = rows.flatMap((row) => keys.map((k) => toSqlValue(row[k])));

    const result = await client.query(
      `INSERT INTO ${fullTable} (${cols}) VALUES ${rowPh} RETURNING *`,
      values
    );
    return this._formatResult(result.rows);
  }

  async _execUpsert(client, fullTable) {
    const rows = this._insertRows;
    if (!rows?.length) return { data: [], error: null };

    const keys = Object.keys(rows[0]);
    const cols = keys.map((k) => `"${k}"`).join(", ");
    let idx = 1;
    const rowPh = rows
      .map((row) => `(${keys.map(() => `$${idx++}`).join(", ")})`)
      .join(", ");
    const values = rows.flatMap((row) => keys.map((k) => toSqlValue(row[k])));

    const conflictTarget = this._upsertOpts?.onConflict
      ? this._upsertOpts.onConflict
          .split(",")
          .map((c) => `"${c.trim()}"`)
          .join(", ")
      : '"id"';

    const updateKeys = keys.filter((k) => k !== "id" && k !== "created_at");
    const updateSet = updateKeys.map((k) => `"${k}" = EXCLUDED."${k}"`).join(", ");

    const sql =
      `INSERT INTO ${fullTable} (${cols}) VALUES ${rowPh} ` +
      `ON CONFLICT (${conflictTarget}) DO UPDATE SET ${updateSet} ` +
      `RETURNING *`;

    const result = await client.query(sql, values);
    return this._formatResult(result.rows);
  }

  async _execUpdate(client, fullTable) {
    const data = this._updateData;
    const keys = Object.keys(data);
    if (!keys.length) return { data: [], error: null };

    const setClause = keys.map((k, i) => `"${k}" = $${i + 1}`).join(", ");
    const updateVals = keys.map((k) => toSqlValue(data[k]));

    const { sql: where, values: whereVals } = this._buildWhere(keys.length + 1);

    const result = await client.query(
      `UPDATE ${fullTable} SET ${setClause}${where} RETURNING *`,
      [...updateVals, ...whereVals]
    );
    return this._formatResult(result.rows);
  }

  async _execDelete(client, fullTable) {
    const { sql: where, values } = this._buildWhere(1);
    const result = await client.query(
      `DELETE FROM ${fullTable}${where} RETURNING *`,
      values
    );
    return this._formatResult(result.rows);
  }
}

// Mimics the Supabase client's schema() method for multi-tenant routing.
export class SchemaClient {
  constructor(pool, schema) {
    this._pool = pool;
    this._schema = schema;
  }

  from(table) {
    return new QueryBuilder(this._pool, this._schema).from(table);
  }

  schema(name) {
    return new SchemaClient(this._pool, name);
  }
}
