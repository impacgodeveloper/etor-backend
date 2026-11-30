// Private file storage for generated exports (local disk, outside uploads/, never served statically).
//
//  * <EXPORT_DIR>/<tenant-hash>/<random>.<ext>   tenant-hash = HMAC(schema) -> not reversible, not guessable
//  * file names are 192-bit random, so a leaked name is useless without a valid authorised session
//  * the only way to read a file is resolve(reference), which re-validates the reference format and refuses
//    anything that could leave the export directory
//  * a file is written as <jobId>.part and renamed on success: a crash never leaves a half file under a final name
import crypto from "crypto";
import fs from "fs";
import path from "path";

const REF_RE = /^[a-f0-9]{16}\/[a-f0-9]{48}\.(xlsx|csv)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const createExportStorage = (cfg) => {
  const base = cfg.dir;
  const tenantHash = (schema) => crypto.createHmac("sha256", cfg.fileSecret || "export-files").update(String(schema)).digest("hex").slice(0, 16);

  const ensureDir = async (dir) => { await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 }); };

  return {
    base,
    tenantHash,

    // Fail early (before generating anything) when the disk is nearly full.
    async assertFreeSpace() {
      await ensureDir(base);
      if (!cfg.minFreeBytes || typeof fs.promises.statfs !== "function") return;
      const s = await fs.promises.statfs(base);
      if (s.bavail * s.bsize < cfg.minFreeBytes) {
        const err = new Error("insufficient storage"); err.code = "ENOSPC"; throw err;
      }
    },

    async partPath(schema, jobId) {
      if (!UUID_RE.test(jobId)) throw new Error("invalid job id");
      const dir = path.join(base, tenantHash(schema));
      await ensureDir(dir);
      return path.join(dir, `${jobId.toLowerCase()}.part`);
    },

    // part -> final (atomic rename inside the same folder). Returns the private reference stored in the job row.
    async finalize(schema, partFile, ext) {
      const dirName = tenantHash(schema);
      const key = crypto.randomBytes(24).toString("hex");
      const ref = `${dirName}/${key}.${ext}`;
      const finalPath = path.join(base, dirName, `${key}.${ext}`);
      const fh = await fs.promises.open(partFile, "r+");
      try { await fh.sync(); } finally { await fh.close(); }
      await fs.promises.rename(partFile, finalPath);
      const stat = await fs.promises.stat(finalPath);
      return { reference: ref, size: stat.size };
    },

    // Absolute path for a stored reference, or null when the reference is malformed / outside the folder.
    resolve(reference) {
      if (typeof reference !== "string" || !REF_RE.test(reference)) return null;
      const abs = path.resolve(base, reference);
      return abs.startsWith(path.resolve(base) + path.sep) ? abs : null;
    },

    // Does the reference belong to this tenant's folder? (defence in depth for downloads)
    belongsTo(schema, reference) {
      return typeof reference === "string" && reference.startsWith(tenantHash(schema) + "/");
    },

    async remove(reference) {
      const abs = this.resolve(reference);
      if (!abs) return false;
      try { await fs.promises.unlink(abs); return true; } catch (e) { if (e.code === "ENOENT") return false; throw e; }
    },

    async removeFile(file) { try { await fs.promises.unlink(file); } catch (e) { if (e.code !== "ENOENT") throw e; } },

    // .part files older than maxAgeMs. Returns the list; deletes them only when apply is true.
    async staleTemp(maxAgeMs, apply) {
      const found = [];
      let dirs = [];
      try { dirs = await fs.promises.readdir(base, { withFileTypes: true }); } catch { return found; }
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const dir = path.join(base, d.name);
        for (const f of await fs.promises.readdir(dir)) {
          if (!f.endsWith(".part")) continue;
          const p = path.join(dir, f);
          const st = await fs.promises.stat(p);
          if (Date.now() - st.mtimeMs > maxAgeMs) { found.push(p); if (apply) await fs.promises.unlink(p); }
        }
      }
      return found;
    },
  };
};
