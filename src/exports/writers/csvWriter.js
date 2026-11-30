// Streaming CSV writer (RFC 4180): rows go straight to the file in chunks, honouring back-pressure, so memory
// does not depend on the number of rows.
//  * UTF-8 with a BOM (Excel opens it correctly), CRLF line endings, header row first
//  * fields containing a comma, quote, CR or LF are quoted; quotes are doubled
//  * text cells that would be read as a formula by a spreadsheet (start with = + - @ tab CR) get a leading '
//    (CSV/formula-injection guard). Numbers and dates are never altered.
//  * dates are ISO-8601 in UTC; money is the exact decimal string from PostgreSQL (no float rounding)
import fs from "fs";
import { once } from "events";

const NEEDS_QUOTE = /[",\r\n]/;
const FORMULA_START = /^[=+\-@\t\r]/;

export const csvCell = (value, type) => {
  if (value === null || value === undefined) return "";
  let s;
  if (value instanceof Date) s = Number.isNaN(value.getTime()) ? "" : value.toISOString();
  else if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") s = String(value);
  else {
    s = String(value);
    if (type === "text" && FORMULA_START.test(s)) s = "'" + s;
  }
  return NEEDS_QUOTE.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export class CsvWriter {
  constructor(filePath, columns, { chunkBytes = 256 * 1024 } = {}) {
    this.columns = columns;
    this.rowsWritten = 0;
    this.chunkBytes = chunkBytes;
    this.buf = [];
    this.bufLen = 0;
    this.error = null;
    this.stream = fs.createWriteStream(filePath, { flags: "w", mode: 0o600 });
    this.stream.on("error", (e) => { this.error = e; });
    this._push("﻿" + columns.map((c) => csvCell(c.header, "header")).join(",") + "\r\n");
  }

  _push(s) { this.buf.push(s); this.bufLen += s.length; }

  async _flush() {
    if (this.error) throw this.error;
    if (!this.bufLen) return;
    const chunk = this.buf.join("");
    this.buf = []; this.bufLen = 0;
    if (!this.stream.write(chunk)) await Promise.race([once(this.stream, "drain"), once(this.stream, "error").then(([e]) => { throw e; })]);
    if (this.error) throw this.error;
  }

  async writeRows(rows) {
    for (const row of rows) {
      this._push(this.columns.map((c) => csvCell(row[c.key], c.type)).join(",") + "\r\n");
      this.rowsWritten++;
      if (this.bufLen >= this.chunkBytes) await this._flush();
    }
    await this._flush();
  }

  async close() {
    await this._flush();
    await new Promise((resolve, reject) => {
      if (this.error) return reject(this.error);
      this.stream.end((err) => (err ? reject(err) : resolve()));
    });
    if (this.error) throw this.error;
  }

  // Abort: release the file handle without finalizing (the caller deletes the partial file).
  destroy() { try { this.stream.destroy(); } catch { /* already closed */ } }
}
