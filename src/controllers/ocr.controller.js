// POST /api/ocr/plot-document — read a plot document and return the fields
// found in it, so the "Add Plot" form can be pre-filled. Nothing is saved:
// the user reviews/edits the form and saves it the normal way.
//
//   • PDF with a text layer  → text read directly (fast, exact)
//   • Image (JPG/PNG/WEBP/…) → OCR with Tesseract (runs on this server; the
//     English language data is downloaded once into .ocr-cache/)
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { parsePlotDocument } from "../utils/plotDocumentParser.js";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OCR_CACHE = path.resolve(__dirname, "../../.ocr-cache");

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/webp", "image/bmp", "image/tiff", "image/gif"];
const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|tiff?|gif)$/i;

// Reads the text layer of a PDF with the pdf.js build bundled in pdf-parse.
// (pdf-parse's own wrapper also reads document metadata, which rejects some
// valid PDFs — so pdf.js is called directly.) Text items are regrouped into
// lines by their vertical position so "Label: value" pairs stay together.
async function readPdf(buffer) {
  const pdfjs = require("pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js");
  pdfjs.disableWorker = true;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) });
  const pages = [];
  for (let p = 1; p <= Math.min(doc.numPages, 10); p++) {
    const page = await doc.getPage(p);
    const { items } = await page.getTextContent();
    const lines = new Map();
    for (const it of items) {
      const y = Math.round(it.transform[5]);
      const key = [...lines.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
      if (!lines.has(key)) lines.set(key, []);
      lines.get(key).push({ x: it.transform[4], s: it.str });
    }
    pages.push([...lines.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, parts]) => parts.sort((a, b) => a.x - b.x).map((q) => q.s).join(" ").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n"));
  }
  doc.destroy?.();
  return pages.join("\n");
}

async function readImage(buffer) {
  const { createWorker } = await import("tesseract.js");
  // A short-lived worker per request keeps memory low on small servers.
  const worker = await createWorker("eng", 1, { cachePath: OCR_CACHE });
  try {
    const { data } = await worker.recognize(buffer);
    return data.text || "";
  } finally {
    await worker.terminate();
  }
}

export const extractPlotDocument = async (req, res, next) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ success: false, message: "Please choose a document to upload" });

    const name = file.originalname || "";
    const isPdf = file.mimetype === "application/pdf" || /\.pdf$/i.test(name);
    const isImage = IMAGE_TYPES.includes(file.mimetype) || IMAGE_EXT.test(name);
    if (!isPdf && !isImage) {
      return res.status(400).json({ success: false, message: "Upload a PDF or an image (JPG, PNG, WEBP)" });
    }

    let text = "";
    try {
      text = isPdf ? await readPdf(file.buffer) : await readImage(file.buffer);
    } catch (err) {
      console.error("[OCR] read failed:", err.message);
      return res.status(422).json({ success: false, message: "Couldn't read this document. Try a clearer photo or a different file." });
    }

    if (text.replace(/\s/g, "").length < 15) {
      return res.status(422).json({
        success: false,
        message: isPdf
          ? "This PDF has no readable text (it is probably a scanned image). Upload a photo/screenshot of it instead."
          : "No text could be read from this image. Use a sharper, well-lit photo.",
      });
    }

    const fields = parsePlotDocument(text);
    res.status(200).json({ success: true, data: { fields, text: text.trim().slice(0, 20000), source: isPdf ? "pdf" : "ocr" } });
  } catch (err) {
    next(err);
  }
};
