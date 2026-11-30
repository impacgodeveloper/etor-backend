// Streaming Excel writer (ExcelJS WorkbookWriter): every row is committed as it is added, so the workbook is never
// held in memory.
//  * header row (bold, frozen) on every worksheet
//  * a worksheet holds at most `maxRows` rows INCLUDING the header (Excel's limit is 1,048,576); the next rows
//    continue on "<Title> (2)", "<Title> (3)" ... with the same header — no rows are ever dropped
//  * dates are real Excel dates; money is a real number with a #,##0.00 format
//  * shared strings are off (inline strings) to keep memory flat on million-row files
import ExcelJS from "exceljs";

const DATE_FMT = "yyyy-mm-dd hh:mm:ss";
const MONEY_FMT = "#,##0.00";

const cellValue = (value, type) => {
  if (value === null || value === undefined) return null;
  if (type === "datetime") {
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (type === "money") {
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) ? n : String(value);
  }
  if (value instanceof Date) return value.toISOString();
  return typeof value === "number" || typeof value === "boolean" ? value : String(value);
};

export class XlsxWriter {
  constructor(filePath, columns, { title = "Export", maxRows = 1048576 } = {}) {
    this.columns = columns;
    this.title = title.slice(0, 25);
    this.maxRows = maxRows;
    this.rowsWritten = 0;
    this.sheetCount = 0;
    this.rowsOnSheet = 0;
    this.workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: filePath, useStyles: true, useSharedStrings: false });
    this.sheet = null;
    this._newSheet();
  }

  _newSheet() {
    if (this.sheet) this.sheet.commit();
    this.sheetCount++;
    const name = this.sheetCount === 1 ? this.title : `${this.title} (${this.sheetCount})`;
    this.sheet = this.workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    this.sheet.columns = this.columns.map((c) => ({
      header: c.header, key: c.key, width: c.width || 16,
      style: c.type === "datetime" ? { numFmt: DATE_FMT } : c.type === "money" ? { numFmt: MONEY_FMT } : {},
    }));
    const header = this.sheet.getRow(1);
    header.font = { bold: true };
    header.commit();
    this.rowsOnSheet = 1;
  }

  async writeRows(rows) {
    for (const row of rows) {
      if (this.rowsOnSheet >= this.maxRows) this._newSheet();
      const out = {};
      for (const c of this.columns) out[c.key] = cellValue(row[c.key], c.type);
      this.sheet.addRow(out).commit();
      this.rowsOnSheet++;
      this.rowsWritten++;
    }
    // let the event loop breathe between batches (stream flush, lock renewal, health checks)
    await new Promise((r) => setImmediate(r));
  }

  async close() {
    this.sheet.commit();
    await this.workbook.commit();
  }

  destroy() { /* the caller deletes the partial file; ExcelJS holds no other handle we can release */ }
}
