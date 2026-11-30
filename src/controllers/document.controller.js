import { tenantDb } from "../utils/tenantDb.js";
import { runList, runKeysetList, wantsCursor } from "../utils/pagination.js";
import { partnerInTenant, plotInTenant, unknownPartner } from "../utils/tenantRefs.js";
import { saveFile, deleteLocalFile } from "../utils/localStorage.js";

// GET /api/documents?related_user_id=xxx
export const getAllDocuments = (req, res, next) =>
  runList(req, res, next, {
    db: tenantDb, table: "documents", select: "*",
    filters: {
      related_user_id: { type: "uuid" }, type: {},
      dateFrom: { col: "upload_date", type: "dateFrom" }, dateTo: { col: "upload_date", type: "dateTo" },
    },
    search: ["title", "file_name", "type"],
    sortable: { upload_date: "upload_date", title: "title", type: "type", created_at: "created_at" },
    defaultSort: { col: "upload_date", dir: "desc" },
  });

// GET /api/documents/:id
export const getDocumentById = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { data, error } = await db
      .from("documents").select("*").eq("id", req.params.id).single();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: "Document not found" });
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// POST /api/documents (with file upload via multipart/form-data)
export const uploadDocument = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { title, type, related_user_id } = req.body;
    if (!title || !type) {
      return res.status(400).json({ success: false, message: "title and type are required" });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: "file is required" });
    }
    if (related_user_id && !(await partnerInTenant(req, related_user_id))) return unknownPartner(res);

    const fileUrl = await saveFile(req.file.buffer, req.tenantSchema, "documents", req.file.originalname);

    const { data, error } = await db
      .from("documents")
      .insert([{
        title,
        type,
        related_user_id: related_user_id || null,
        file_url: fileUrl,
        file_name: req.file.originalname,
      }])
      .select()
      .single();

    if (error) throw error;
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/documents/:id
export const deleteDocument = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { data: doc, error: fetchError } = await db
      .from("documents").select("file_url").eq("id", req.params.id).single();
    if (fetchError) throw fetchError;

    await deleteLocalFile(doc?.file_url, req.tenantSchema);

    const { error } = await db.from("documents").delete().eq("id", req.params.id);
    if (error) throw error;
    res.status(200).json({ success: true, message: "Document deleted" });
  } catch (err) {
    next(err);
  }
};
