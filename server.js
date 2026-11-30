// // ============================================================
// // ETOR ADMIN + PARTNER BACKEND
// // All routes inline. Controllers + middleware in separate files.
// // ============================================================

// import express from "express";
// import cors from "cors";
// import helmet from "helmet";
// import morgan from "morgan";
// import dotenv from "dotenv";
// import multer from "multer";

// // ── Middleware ───────────────────────────────────────────────
// import { authenticate } from "./src/middleware/auth.js";
// import { errorHandler, notFound } from "./src/middleware/errorHandler.js";

// // ── Admin Controllers ────────────────────────────────────────
// import { login, getMe } from "./src/controllers/auth.controller.js";
// import {
//   getAllLayouts, getLayoutById, upsertLayout, updateLayout, deleteLayout,
// } from "./src/controllers/layout.controller.js";
// import {
//   getAllBlocks, getBlockById, upsertBlock, updateBlock, deleteBlock,
// } from "./src/controllers/block.controller.js";
// import {
//   getAllPlots, getPlotById, upsertPlot, updatePlot,
//   updatePlotStatus, updatePayment, assignPlotsToUser, deletePlot,
// } from "./src/controllers/plot.controller.js";
// import {
//   getAllPartners, getPartnerById, createPartner, updatePartner, deletePartner,
// } from "./src/controllers/partnerAdmin.controller.js";
// import {
//   getAllDocuments, getDocumentById, uploadDocument, deleteDocument,
// } from "./src/controllers/document.controller.js";
// import {
//   getAllPayments, createPayment, deletePayment,
// } from "./src/controllers/payment.controller.js";
// import {
//   getCowsForFarm, getAllCows, assignCowsToCustomer, unassignCow,
//   getAssignmentsForCustomer, getAllAssignments,
//   createCow, updateCowLiveFeed, getCowsForUser,
//   getDfmsCows,
// } from "./src/controllers/cow.controller.js";
// import { getDashboardStats } from "./src/controllers/dashboard.controller.js";
// import {
//   getAdminNotifications, getAdminNotificationCount,
//   markAdminNotificationRead, markAllAdminNotificationsRead,
//   getAdminVisitRequests, updateAdminVisitRequest,
//   getAdminTransferRequests, updateAdminTransferRequest,
//   getAdminSupportMessages, getAdminSupportThread, replyToSupportMessage,
// } from "./src/controllers/adminData.controller.js";
// import {
//   getAllEmployees, createEmployee, updateEmployee, deleteEmployee,
// } from "./src/controllers/employee.controller.js";
// import {
//   getTeam, addTeamMember, updateTeamMember, deleteTeamMember,
//   getLeads, createLead, updateLead, deleteLead, addLeadNote, deleteLeadNote, uploadLeadDocument, convertLeadToBooking, getBookings,
// } from "./src/controllers/sales.controller.js";
// import {
//   getMyExpenses, getTeamExpenses, getAllExpenses,
//   createExpense, updateExpenseStatus, reimburseExpense, deleteExpense,
// } from "./src/controllers/travelExpense.controller.js";

// // ── Partner Controllers ──────────────────────────────────────
// import {
//   partnerLogin, getPartnerMe, updatePartnerProfile, changePartnerPassword,
//   uploadAvatar, deleteAvatar,   // ← ADD THESE TWO
// } from "./src/controllers/partnerAuth.controller.js";
// import {
//   getMyCows,
//   getMyPlots, getMyPlotById, getMyTransactions, getMyDocuments,
//   getMyNotifications, markNotificationRead, markAllNotificationsRead,
//   scheduleVisit, getMyVisits, cancelVisit,
//   getMySupportMessages, sendSupportMessage,
//   getMyTransfers, requestOwnershipTransfer, cancelTransfer, getMyDashboard,
// } from "./src/controllers/partnerData.controller.js";

// dotenv.config();

// const app = express();
// app.disable("etag");

// // ============================================================
// // MIDDLEWARE
// // ============================================================
// app.use(helmet({ crossOriginResourcePolicy: false }));

// // ── CORS ─────────────────────────────────────────────────────
// // ALLOWED_ORIGINS in .env should be a comma-separated list of
// // production origins, e.g.:
// //   ALLOWED_ORIGINS=https://etor.com,https://www.etor.com
// // Any localhost/127.0.0.1 origin (any port) is always allowed,
// // since Flutter web's dev server picks a random port each run.
// const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
//   .split(",")
//   .map((o) => o.trim())
//   .filter(Boolean);

// app.use(cors({
//   origin: (origin, callback) => {
//     // Allow non-browser requests (curl, server-to-server, no Origin header)
//     if (!origin) return callback(null, true);

//     // Allow any localhost/127.0.0.1 port — Flutter web dev server uses random ports
//     if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
//       return callback(null, true);
//     }

//     // Allow explicitly whitelisted production origins
//     if (allowedOrigins.includes(origin)) {
//       return callback(null, true);
//     }

//     return callback(new Error(`Not allowed by CORS: ${origin}`));
//   },
//   credentials: true,
// }));

// app.use(express.json({ limit: "10mb" }));
// app.use(express.urlencoded({ extended: true, limit: "10mb" }));
// app.use(morgan("dev"));

// const upload = multer({
//   storage: multer.memoryStorage(),
//   limits: { fileSize: 25 * 1024 * 1024 },
// });

// // ============================================================
// // HEALTH CHECK
// // ============================================================
// app.get("/", (req, res) => res.send("Etor Backend running 🚀"));
// app.get("/api/test", (req, res) =>
//   res.status(200).json({ success: true, message: "API is working 🚀" })
// );
// app.get("/api/test-supabase", async (req, res) => {
//   const { supabase } = await import("./src/config/supabase.js");
//   const { data, error } = await supabase
//     .from("partners")
//     .select("id, email, is_active")
//     .eq("email", "partner@test.com")
//     .single();
//   res.json({ data, error });
// });
// app.get("/api/test-api-table", async (req, res) => {
//   try {
//     const { supabase } = await import("./src/config/supabase.js");

//     const { data, error } = await supabase
//       .from("test_api")
//       .select("*");

//     res.json({ data, error });
//   } catch (err) {
//     console.error(err);
//     res.status(500).json({
//       success: false,
//       error: err.message
//     });
//   }
// });

// // ============================================================
// // ADMIN AUTH ROUTES
// // ============================================================
// app.post("/api/auth/login", login);
// app.get("/api/auth/me", authenticate, getMe);

// // ============================================================
// // ADMIN LAYOUT ROUTES
// // ============================================================
// app.get("/api/layouts", authenticate, getAllLayouts);
// app.get("/api/layouts/:id", authenticate, getLayoutById);
// app.post("/api/layouts", authenticate, upsertLayout);
// app.put("/api/layouts/:id", authenticate, updateLayout);
// app.delete("/api/layouts/:id", authenticate, deleteLayout);

// // ============================================================
// // ADMIN BLOCK ROUTES
// // ============================================================
// app.get("/api/blocks", authenticate, getAllBlocks);
// app.get("/api/blocks/:id", authenticate, getBlockById);
// app.post("/api/blocks", authenticate, upsertBlock);
// app.put("/api/blocks/:id", authenticate, updateBlock);
// app.delete("/api/blocks/:id", authenticate, deleteBlock);

// // ============================================================
// // ADMIN PLOT ROUTES
// // ============================================================
// app.get("/api/plots", authenticate, getAllPlots);
// app.post("/api/plots/assign", authenticate, assignPlotsToUser);
// app.get("/api/plots/:id", authenticate, getPlotById);
// app.post("/api/plots", authenticate, upsertPlot);
// app.put("/api/plots/:id", authenticate, updatePlot);
// app.patch("/api/plots/:id/status", authenticate, updatePlotStatus);
// app.patch("/api/plots/:id/payment", authenticate, updatePayment);
// app.delete("/api/plots/:id", authenticate, deletePlot);

// // ============================================================
// // ADMIN PARTNER ROUTES
// // ============================================================
// app.get("/api/partners", authenticate, getAllPartners);
// app.get("/api/partners/:id", authenticate, getPartnerById);
// app.post("/api/partners", authenticate, createPartner);
// app.put("/api/partners/:id", authenticate, updatePartner);
// app.delete("/api/partners/:id", authenticate, deletePartner);

// // ============================================================
// // ADMIN DOCUMENT ROUTES
// // ============================================================
// app.get("/api/documents", authenticate, getAllDocuments);
// app.get("/api/documents/:id", authenticate, getDocumentById);
// app.post("/api/documents", authenticate, upload.single("file"), uploadDocument);
// app.delete("/api/documents/:id", authenticate, deleteDocument);

// // ============================================================
// // ADMIN PAYMENT ROUTES
// // ============================================================
// app.get("/api/payments", authenticate, getAllPayments);
// app.post("/api/payments", authenticate, createPayment);
// app.delete("/api/payments/:id", authenticate, deletePayment);

// // ============================================================
// // ADMIN EMPLOYEE ROUTES
// // ============================================================
// app.get("/api/employees", authenticate, getAllEmployees);
// app.post("/api/employees", authenticate, createEmployee);
// app.put("/api/employees/:id", authenticate, updateEmployee);
// app.delete("/api/employees/:id", authenticate, deleteEmployee);

// // ============================================================
// // SALES TEAM MEMBER ROUTES
// // ============================================================
// app.get("/api/sales/team", authenticate, getTeam);
// app.post("/api/sales/team", authenticate, addTeamMember);
// app.put("/api/sales/team/:id", authenticate, updateTeamMember);
// app.delete("/api/sales/team/:id", authenticate, deleteTeamMember);

// // ============================================================
// // SALES LEAD & BOOKING ROUTES
// // ============================================================
// app.get("/api/sales/leads", authenticate, getLeads);
// app.post("/api/sales/leads", authenticate, createLead);
// app.put("/api/sales/leads/:id", authenticate, updateLead);
// app.delete("/api/sales/leads/:id", authenticate, deleteLead);
// app.post("/api/sales/leads/:id/notes", authenticate, addLeadNote);
// app.post("/api/sales/leads/:id/document", authenticate, upload.single("file"), uploadLeadDocument);
// app.post("/api/sales/leads/:id/convert", authenticate, convertLeadToBooking);
// app.get("/api/sales/bookings", authenticate, getBookings);

// // ============================================================
// // ADMIN TRAVEL EXPENSE ROUTES
// // ============================================================
// app.get("/api/travel-expenses/mine", authenticate, getMyExpenses);
// app.get("/api/travel-expenses/team", authenticate, getTeamExpenses);
// app.get("/api/travel-expenses", authenticate, getAllExpenses);
// app.post("/api/travel-expenses", authenticate, upload.single("file"), createExpense);
// app.patch("/api/travel-expenses/:id/status", authenticate, updateExpenseStatus);
// app.patch("/api/travel-expenses/:id/reimburse", authenticate, reimburseExpense);
// app.delete("/api/travel-expenses/:id", authenticate, deleteExpense);

// // ============================================================
// // ADMIN COW ROUTES
// // ============================================================
// app.get("/api/cows/farms", authenticate, async (req, res) => {
//   try {
//     const { default: fetch } = await import("node-fetch").catch(() => ({ default: globalThis.fetch }));
//     const baseUrl = process.env.DFMS_API_URL || "https://dfms.impacgo.com";
//     const token = process.env.DFMS_ADMIN_TOKEN || "";
//     const response = await fetch(`${baseUrl}/api/admins`, {
//       headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
//     });
//     if (!response.ok) return res.status(200).json({ success: true, data: [] });
//     const data = await response.json();
//     res.status(200).json({ success: true, data: Array.isArray(data) ? data : [] });
//   } catch {
//     res.status(200).json({ success: true, data: [] });
//   }
// });
// app.get("/api/cows", authenticate, getAllCows);
// app.post("/api/cows", authenticate, createCow);
// app.get("/api/cows/dfms/list", authenticate, getDfmsCows);
// app.get("/api/cows/farm/:farmAdminId", authenticate, getCowsForFarm);
// app.get("/api/cows/assignments", authenticate, getAllAssignments);
// app.get("/api/cows/assignments/:customerId", authenticate, getAssignmentsForCustomer);
// app.get("/api/cows/for-user/:userId", authenticate, getCowsForUser);
// app.post("/api/cows/assign", authenticate, assignCowsToCustomer);
// app.post("/api/cows/assign/remove", authenticate, unassignCow);
// app.delete("/api/cows/assign", authenticate, unassignCow);
// app.patch("/api/cows/:id/live-feed", authenticate, updateCowLiveFeed);

// // ============================================================
// // ADMIN DASHBOARD
// // ============================================================
// app.get("/api/dashboard/stats", authenticate, getDashboardStats);

// // ============================================================
// // ADMIN NOTIFICATIONS + REQUESTS
// // ============================================================
// // mark-all-read MUST come before /:id/read
// app.patch("/api/admin/notifications/mark-all-read", authenticate, markAllAdminNotificationsRead);
// app.get("/api/admin/notifications/count", authenticate, getAdminNotificationCount);
// app.get("/api/admin/notifications", authenticate, getAdminNotifications);
// app.patch("/api/admin/notifications/:id/read", authenticate, markAdminNotificationRead);

// app.get("/api/admin/requests/visits", authenticate, getAdminVisitRequests);
// app.patch("/api/admin/requests/visits/:id", authenticate, updateAdminVisitRequest);

// app.get("/api/admin/requests/transfers", authenticate, getAdminTransferRequests);
// app.patch("/api/admin/requests/transfers/:id", authenticate, updateAdminTransferRequest);

// app.get("/api/admin/requests/support", authenticate, getAdminSupportMessages);
// app.get("/api/admin/support/:partnerId/thread", authenticate, getAdminSupportThread);
// app.post("/api/admin/requests/support/:partnerId/reply", authenticate, replyToSupportMessage);

// // ============================================================
// // PARTNER AUTH ROUTES (separate JWT, role: "partner")
// // ============================================================
// app.post("/api/partner-auth/login", partnerLogin);
// app.get("/api/partner-auth/me", authenticate, getPartnerMe);
// app.put("/api/partner-auth/profile", authenticate, updatePartnerProfile);
// app.post("/api/partner-auth/change-password", authenticate, changePartnerPassword);

// // Avatar upload/delete (NEW)
// app.post("/api/partner-auth/avatar", authenticate, upload.single("file"), uploadAvatar);
// app.delete("/api/partner-auth/avatar", authenticate, deleteAvatar);

// // ============================================================
// // PARTNER DATA ROUTES (scoped to logged-in partner)
// // ============================================================
// app.get("/api/partner/dashboard", authenticate, getMyDashboard);

// app.get("/api/partner/cows", authenticate, getMyCows);

// app.get("/api/partner/plots", authenticate, getMyPlots);
// app.get("/api/partner/plots/:id", authenticate, getMyPlotById);

// app.get("/api/partner/transactions", authenticate, getMyTransactions);
// app.get("/api/partner/documents", authenticate, getMyDocuments);
// app.post("/api/partner/documents", authenticate, upload.single("file"), async (req, res, next) => {
//   req.body.related_user_id = req.user.id;
//   return uploadDocument(req, res, next);
// });

// // /mark-all-read MUST come before /:id/read (more specific routes first)
// app.patch("/api/partner/notifications/mark-all-read", authenticate, markAllNotificationsRead);
// app.get("/api/partner/notifications", authenticate, getMyNotifications);
// app.patch("/api/partner/notifications/:id/read", authenticate, markNotificationRead);

// app.post("/api/partner/visits", authenticate, scheduleVisit);
// app.get("/api/partner/visits", authenticate, getMyVisits);
// app.delete("/api/partner/visits/:id", authenticate, cancelVisit);

// app.get("/api/partner/support", authenticate, getMySupportMessages);
// app.post("/api/partner/support", authenticate, sendSupportMessage);

// app.get("/api/partner/ownership-transfer", authenticate, getMyTransfers);
// app.post("/api/partner/ownership-transfer", authenticate, requestOwnershipTransfer);
// app.delete("/api/partner/ownership-transfer/:id", authenticate, cancelTransfer);

// // ============================================================
// // ERROR HANDLERS (must be last)
// // ============================================================
// app.use(notFound);
// app.use(errorHandler);

// // ============================================================
// // START SERVER
// // ============================================================

// const PORT = process.env.PORT || 5000;
// app.listen(PORT, () => {
//   console.log(`\n🚀 Server running on port ${PORT}`);

// });
// ============================================================
// ETOR ADMIN + PARTNER BACKEND
// All routes inline. Controllers + middleware in separate files.
// ============================================================

import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { requestMetrics, metricsSnapshot } from "./src/monitoring/metrics.js";
import { createGracefulShutdown, installSignalHandlers, closeHttpServer } from "./src/utils/gracefulShutdown.js";
import dotenv from "dotenv";
import multer from "multer";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

// ── Middleware ───────────────────────────────────────────────
import { authStaff, authPartner } from "./src/middleware/auth.js";
import { requireUploadAccess, redactTokenInUrl } from "./src/middleware/uploadsAuth.js";
import { authenticatePlatform } from "./src/middleware/platformAuth.js";
import { errorHandler, notFound } from "./src/middleware/errorHandler.js";
import { pool } from "./src/config/supabase.js";
import { startTrialExpiryCron } from "./src/utils/trialExpiryCron.js";
import { attachRealtime, closeRealtime, connectedCount } from "./src/realtime/hub.js";
import { realtimeEvents, startTrialDeadlineWatcher } from "./src/realtime/events.js";
import { initCache, shutdownCache, getCacheStats, cacheHealth } from "./src/cache/cache.js";
import { cacheRoute, cacheInvalidation } from "./src/cache/routeCache.js";
import { paginationValidator } from "./src/middleware/paginationValidator.js";

// ── Platform (Super Admin) Controllers ────────────────────────
import { platformLogin, getPlatformMe } from "./src/controllers/platformAuth.controller.js";
import {
  listTenants, getTenant, createTenant,
  extendTenantTrial, renewTenantSubscription, upgradeTenantPlan, setTenantActiveStatus,
  getTenantAuditLog, getTenantNotifications, getAllNotifications, getPlatformDashboard,
  listAdminUsersView,
} from "./src/controllers/platformTenant.controller.js";
import {
  getNotificationSettings, updateNotificationSettings,
} from "./src/controllers/platformSettings.controller.js";
import { listRoles, updateRolePermissions } from "./src/controllers/platformRoles.controller.js";
import { listSettings, updateSettings } from "./src/controllers/platformConfig.controller.js";

// ── Admin Controllers ────────────────────────────────────────
import { login, getMe, register } from "./src/controllers/auth.controller.js";
import {
  getAllLayouts, getLayoutById, upsertLayout, updateLayout, deleteLayout,
} from "./src/controllers/layout.controller.js";
import {
  getAllBlocks, getBlockById, upsertBlock, updateBlock, deleteBlock,
} from "./src/controllers/block.controller.js";
import {
  getAllPlots, getPlotById, upsertPlot, updatePlot,
  updatePlotStatus, updatePayment, assignPlotsToUser, deletePlot,
} from "./src/controllers/plot.controller.js";
import {
  getAllPartners, getPartnerById, createPartner, updatePartner, deletePartner,
} from "./src/controllers/partnerAdmin.controller.js";
import {
  getAllDocuments, getDocumentById, uploadDocument, deleteDocument,
} from "./src/controllers/document.controller.js";
import {
  getAllPayments, createPayment, deletePayment,
} from "./src/controllers/payment.controller.js";
import {
  createExport, listExports, getExport, downloadExport, cancelExport,
} from "./src/controllers/exportController.js";
import {
  getCowsForFarm, getAllCows, assignCowsToCustomer, unassignCow,
  getAssignmentsForCustomer, getAllAssignments,
  createCow, updateCowLiveFeed, getCowsForUser,
  getDfmsCows,
} from "./src/controllers/cow.controller.js";
import { getDashboardStats } from "./src/controllers/dashboard.controller.js";
import { extractPlotDocument } from "./src/controllers/ocr.controller.js";
import {
  getAdminNotifications, getAdminNotificationCount,
  markAdminNotificationRead, markAllAdminNotificationsRead,
  getAdminVisitRequests, updateAdminVisitRequest,
  getAdminTransferRequests, updateAdminTransferRequest,
  getAdminSupportMessages, getAdminSupportThread, replyToSupportMessage,
} from "./src/controllers/adminData.controller.js";
import {
  getAllEmployees, getEmployeeById, createEmployee, updateEmployee, deleteEmployee,
} from "./src/controllers/employee.controller.js";
import {
  getTeam, addTeamMember, updateTeamMember, deleteTeamMember,
  getLeads, getLeadById, getLeadsSummary, createLead, updateLead, deleteLead, addLeadNote, deleteLeadNote, uploadLeadDocument, convertLeadToBooking, getBookings,
} from "./src/controllers/sales.controller.js";
import {
  getMyExpenses, getTeamExpenses, getAllExpenses,
  createExpense, updateExpense, updateExpenseStatus, reimburseExpense, deleteExpense,
} from "./src/controllers/travelExpense.controller.js";

// ── Partner Controllers ──────────────────────────────────────
import {
  partnerLogin, getPartnerMe, updatePartnerProfile, changePartnerPassword,
  uploadAvatar, deleteAvatar,   // ← ADD THESE TWO
} from "./src/controllers/partnerAuth.controller.js";
import {
  getMyCows,
  getMyPlots, getMyPlotById, getMyTransactions, getMyDocuments,
  getMyNotifications, markNotificationRead, markAllNotificationsRead,
  scheduleVisit, getMyVisits, cancelVisit,
  getMySupportMessages, sendSupportMessage,
  getMyTransfers, requestOwnershipTransfer, cancelTransfer, getMyDashboard,
} from "./src/controllers/partnerData.controller.js";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
app.disable("etag");

// ============================================================
// MIDDLEWARE
// ============================================================
app.use(helmet({ crossOriginResourcePolicy: false }));

// ── CORS ─────────────────────────────────────────────────────
// ALLOWED_ORIGINS in .env: comma-separated list of allowed origins.
// If unset (or "*"), every origin is allowed — useful during early dev.
const _allowedOrigins = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const _corsOptions = {
  origin: (origin, callback) => {
    // Non-browser / server-to-server requests have no Origin header — allow.
    if (!origin) return callback(null, true);
    // Wildcard or explicit match.
    if (
      _allowedOrigins.includes("*") ||
      _allowedOrigins.includes(origin) ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
    ) {
      return callback(null, true);
    }
    return callback(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
  methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-tenant-schema"],
  optionsSuccessStatus: 204,
};

// Handle preflight for every route first, then apply CORS to all responses.
app.options("*", cors(_corsOptions));
app.use(cors(_corsOptions));



app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
// File URLs carry ?token=<JWT>; keep it out of the request log.
morgan.token("url", (req) => redactTokenInUrl(req.originalUrl || req.url));
app.use(morgan("dev"));
// Latency / error / pool metrics per route pattern (in-process, no URLs or parameters recorded).
app.use(requestMetrics());
// Redis cache (no-op unless REDIS_ENABLED=true). Invalidation runs before the
// response is flushed; if Redis is unavailable the API simply uses the database.
initCache();
app.use(cacheInvalidation);
app.use(realtimeEvents);
// Standard list parameters (limit, cursor, sort_by, sort_order, start_date, end_date): malformed values get a
// 400 before any controller runs. Modules still whitelist their own filters and sort columns.
app.use("/api", paginationValidator);

// ── Tenant resolution ────────────────────────────────────────
// EVERY controller converted so far calls tenantDb(req), which reads
// req.tenantSchema — so it has to be set before ANY route runs, including
// the unauthenticated ones (POST /api/auth/login, POST /api/partner-auth/login),
// since those log in before there's a JWT to derive anything from.
//
// PLACEHOLDER: this reads an `x-tenant-schema` header. Replace this with
// whatever actually identifies a tenant in this app — a subdomain
// (req.hostname), a slug in the URL, a lookup against a domains table, etc.
// Until this matches the real tenant-resolution rule, every tenantDb(req)
// call in every controller will throw or hit the wrong schema.


const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

// Serve uploaded files (documents, avatars, receipts, leads) — only to a
// signed-in user of the tenant that owns the folder (see uploadsAuth.js).
// "?download" asks the browser to save the file instead of opening it.
app.use(
  "/uploads",
  requireUploadAccess,
  (req, res, next) => {
    if (req.query.download !== undefined) res.attachment(req.path.split("/").pop());
    next();
  },
  express.static(join(__dirname, "uploads"), { dotfiles: "deny", index: false })
);

// ============================================================
// HEALTH CHECK
// ============================================================
app.get("/", (req, res) => res.send("Etor Backend running 🚀"));
app.get("/api/test", (req, res) =>
  res.status(200).json({ success: true, message: "API is working 🚀" })
);
app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.status(200).json({ success: true, db: "ok", realtimeClients: connectedCount(), cache: cacheHealth() });
  } catch (err) {
    res.status(503).json({ success: false, db: "unreachable", message: err.message });
  }
});

// ============================================================
// ADMIN AUTH ROUTES
// ============================================================
app.post("/api/auth/register", register);
app.post("/api/auth/login", login);
app.get("/api/auth/me", authStaff, getMe);

// ============================================================
// ADMIN LAYOUT ROUTES
// ============================================================
app.get("/api/layouts", authStaff, cacheRoute({ name: "layouts", deps: ["layouts"], ttl: 300 }), getAllLayouts);
app.get("/api/layouts/:id", authStaff, getLayoutById);
app.post("/api/layouts", authStaff, upsertLayout);
app.put("/api/layouts/:id", authStaff, updateLayout);
app.delete("/api/layouts/:id", authStaff, deleteLayout);

// ============================================================
// ADMIN BLOCK ROUTES
// ============================================================
app.get("/api/blocks", authStaff, cacheRoute({ name: "blocks", deps: ["blocks", "layouts"], ttl: 300 }), getAllBlocks);
app.get("/api/blocks/:id", authStaff, getBlockById);
app.post("/api/blocks", authStaff, upsertBlock);
app.put("/api/blocks/:id", authStaff, updateBlock);
app.delete("/api/blocks/:id", authStaff, deleteBlock);

// ============================================================
// ADMIN PLOT ROUTES
// ============================================================
app.get("/api/plots", authStaff, cacheRoute({ name: "plots", deps: ["plots", "blocks", "layouts"], ttl: 120 }), getAllPlots);
app.post("/api/plots/assign", authStaff, assignPlotsToUser);
app.get("/api/plots/:id", authStaff, getPlotById);
app.post("/api/plots", authStaff, upsertPlot);
app.put("/api/plots/:id", authStaff, updatePlot);
app.patch("/api/plots/:id/status", authStaff, updatePlotStatus);
app.patch("/api/plots/:id/payment", authStaff, updatePayment);
app.delete("/api/plots/:id", authStaff, deletePlot);

// ============================================================
// ADMIN PARTNER ROUTES
// ============================================================
app.get("/api/partners", authStaff, cacheRoute({ name: "partners", deps: ["partners", "plots", "payments"], ttl: 120 }), getAllPartners);
app.get("/api/partners/:id", authStaff, getPartnerById);
app.post("/api/partners", authStaff, createPartner);
app.put("/api/partners/:id", authStaff, updatePartner);
app.delete("/api/partners/:id", authStaff, deletePartner);

// ============================================================
// ADMIN DOCUMENT ROUTES
// ============================================================
app.get("/api/documents", authStaff, getAllDocuments);
app.get("/api/documents/:id", authStaff, getDocumentById);
app.post("/api/documents", authStaff, upload.single("file"), uploadDocument);
app.delete("/api/documents/:id", authStaff, deleteDocument);

// ============================================================
// ADMIN PAYMENT ROUTES
// ============================================================
app.get("/api/payments", authStaff, getAllPayments);
app.post("/api/payments", authStaff, createPayment);
app.delete("/api/payments/:id", authStaff, deletePayment);

// Background exports (queue + separate worker process; see src/exports and docs in the export report).
// Disabled unless EXPORTS_ENABLED=true; identity and tenant come from the verified token only.
app.post("/api/exports", authStaff, createExport);
app.get("/api/exports", authStaff, listExports);
app.get("/api/exports/:id", authStaff, getExport);
app.get("/api/exports/:id/download", authStaff, downloadExport);
app.post("/api/exports/:id/cancel", authStaff, cancelExport);

// ============================================================
// ADMIN EMPLOYEE ROUTES
// ============================================================
app.get("/api/employees", authStaff, getAllEmployees);
app.get("/api/employees/:id", authStaff, getEmployeeById);
app.post("/api/employees", authStaff, createEmployee);
app.put("/api/employees/:id", authStaff, updateEmployee);
app.delete("/api/employees/:id", authStaff, deleteEmployee);

// ============================================================
// SALES TEAM MEMBER ROUTES
// ============================================================
app.get("/api/sales/team", authStaff, getTeam);
app.post("/api/sales/team", authStaff, addTeamMember);
app.put("/api/sales/team/:id", authStaff, updateTeamMember);
app.delete("/api/sales/team/:id", authStaff, deleteTeamMember);

// ============================================================
// SALES LEAD & BOOKING ROUTES
// ============================================================
app.get("/api/sales/leads", authStaff, getLeads);
app.get("/api/sales/leads/summary", authStaff, getLeadsSummary);
app.get("/api/sales/leads/:id", authStaff, getLeadById);
app.post("/api/sales/leads", authStaff, createLead);
app.put("/api/sales/leads/:id", authStaff, updateLead);
app.delete("/api/sales/leads/:id", authStaff, deleteLead);
app.post("/api/sales/leads/:id/notes", authStaff, addLeadNote);
app.delete("/api/sales/leads/:id/notes/:noteId", authStaff, deleteLeadNote);

// OCR: read a plot document (PDF/photo) and return fields to pre-fill the Add Plot form.
app.post("/api/ocr/plot-document", authStaff, upload.single("file"), extractPlotDocument);
app.post("/api/sales/leads/:id/document", authStaff, upload.single("file"), uploadLeadDocument);
app.post("/api/sales/leads/:id/convert", authStaff, convertLeadToBooking);
app.get("/api/sales/bookings", authStaff, getBookings);

// ============================================================
// ADMIN TRAVEL EXPENSE ROUTES
// ============================================================
app.get("/api/travel-expenses/mine", authStaff, getMyExpenses);
app.get("/api/travel-expenses/team", authStaff, getTeamExpenses);
app.get("/api/travel-expenses", authStaff, getAllExpenses);
app.post("/api/travel-expenses", authStaff, upload.single("file"), createExpense);
app.put("/api/travel-expenses/:id", authStaff, upload.single("file"), updateExpense);
app.patch("/api/travel-expenses/:id/status", authStaff, updateExpenseStatus);
app.patch("/api/travel-expenses/:id/reimburse", authStaff, reimburseExpense);
app.delete("/api/travel-expenses/:id", authStaff, deleteExpense);

// ============================================================
// ADMIN COW ROUTES
// ============================================================
app.get("/api/cows/farms", authStaff, async (req, res) => {
  try {
    const { default: fetch } = await import("node-fetch").catch(() => ({ default: globalThis.fetch }));
    const baseUrl = process.env.DFMS_API_URL || "https://dfms.impacgo.com";
    const token = process.env.DFMS_ADMIN_TOKEN || "";
    const response = await fetch(`${baseUrl}/api/admins`, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    if (!response.ok) return res.status(200).json({ success: true, data: [] });
    const data = await response.json();
    res.status(200).json({ success: true, data: Array.isArray(data) ? data : [] });
  } catch {
    res.status(200).json({ success: true, data: [] });
  }
});
app.get("/api/cows", authStaff, getAllCows);
app.post("/api/cows", authStaff, createCow);
// DFMS is an external HTTP API (same data for every tenant): cache briefly, and only successful responses.
app.get("/api/cows/dfms/list", authStaff, cacheRoute({ name: "dfms_cows", scope: "global", ttl: 60, shouldStore: (status, body) => status === 200 && body?.available === true }), getDfmsCows);
app.get("/api/cows/farm/:farmAdminId", authStaff, getCowsForFarm);
app.get("/api/cows/assignments", authStaff, getAllAssignments);
app.get("/api/cows/assignments/:customerId", authStaff, getAssignmentsForCustomer);
app.get("/api/cows/for-user/:userId", authStaff, getCowsForUser);
app.post("/api/cows/assign", authStaff, assignCowsToCustomer);
app.post("/api/cows/assign/remove", authStaff, unassignCow);
app.delete("/api/cows/assign", authStaff, unassignCow);
app.patch("/api/cows/:id/live-feed", authStaff, updateCowLiveFeed);

// ============================================================
// ADMIN DASHBOARD
// ============================================================
app.get("/api/dashboard/stats", authStaff, cacheRoute({ name: "dashboard_stats", deps: ["layouts", "blocks", "plots", "partners", "payments"], ttl: 60 }), getDashboardStats);

// ============================================================
// ADMIN NOTIFICATIONS + REQUESTS
// ============================================================
// mark-all-read MUST come before /:id/read
app.patch("/api/admin/notifications/mark-all-read", authStaff, markAllAdminNotificationsRead);
app.get("/api/admin/notifications/count", authStaff, getAdminNotificationCount);
app.get("/api/admin/notifications", authStaff, getAdminNotifications);
app.patch("/api/admin/notifications/:id/read", authStaff, markAdminNotificationRead);

app.get("/api/admin/requests/visits", authStaff, getAdminVisitRequests);
app.patch("/api/admin/requests/visits/:id", authStaff, updateAdminVisitRequest);

app.get("/api/admin/requests/transfers", authStaff, getAdminTransferRequests);
app.patch("/api/admin/requests/transfers/:id", authStaff, updateAdminTransferRequest);

app.get("/api/admin/requests/support", authStaff, getAdminSupportMessages);
app.get("/api/admin/support/:partnerId/thread", authStaff, getAdminSupportThread);
app.post("/api/admin/requests/support/:partnerId/reply", authStaff, replyToSupportMessage);

// ============================================================
// PLATFORM (SUPER ADMIN) ROUTES — separate JWT/role, never subject to
// any tenant's trial/subscription gate (see src/middleware/platformAuth.js)
// ============================================================
app.post("/api/platform/auth/login", platformLogin);
app.get("/api/platform/auth/me", authenticatePlatform, getPlatformMe);

app.get("/api/platform/dashboard", authenticatePlatform, cacheRoute({ name: "platform_dashboard", scope: "platform", deps: ["tenants"], ttl: 30 }), getPlatformDashboard);
app.get("/api/platform/cache/stats", authenticatePlatform, async (req, res, next) => {
  try { res.status(200).json({ success: true, data: await getCacheStats() }); } catch (err) { next(err); }
});

app.get("/api/platform/metrics", authenticatePlatform, (req, res) => res.status(200).json({ success: true, data: metricsSnapshot({ pool }) }));

app.get("/api/platform/tenants", authenticatePlatform, listTenants);
app.post("/api/platform/tenants", authenticatePlatform, createTenant);
app.get("/api/platform/tenants/:id", authenticatePlatform, getTenant);
app.post("/api/platform/tenants/:id/extend", authenticatePlatform, extendTenantTrial);
app.post("/api/platform/tenants/:id/renew", authenticatePlatform, renewTenantSubscription);
app.post("/api/platform/tenants/:id/upgrade", authenticatePlatform, upgradeTenantPlan);
app.patch("/api/platform/tenants/:id/active", authenticatePlatform, setTenantActiveStatus);
app.get("/api/platform/tenants/:id/audit-log", authenticatePlatform, getTenantAuditLog);
app.get("/api/platform/tenants/:id/notifications", authenticatePlatform, getTenantNotifications);

app.get("/api/platform/notifications", authenticatePlatform, getAllNotifications);
app.get("/api/platform/notification-settings", authenticatePlatform, getNotificationSettings);
app.put("/api/platform/notification-settings", authenticatePlatform, updateNotificationSettings);

app.get("/api/platform/admin-users", authenticatePlatform, listAdminUsersView);

app.get("/api/platform/roles", authenticatePlatform, cacheRoute({ name: "platform_roles", scope: "platform", deps: ["platform_settings"], ttl: 300 }), listRoles);
app.put("/api/platform/roles/:id/permissions", authenticatePlatform, updateRolePermissions);

app.get("/api/platform/settings", authenticatePlatform, cacheRoute({ name: "platform_settings", scope: "platform", deps: ["platform_settings"], ttl: 300 }), listSettings);
app.put("/api/platform/settings", authenticatePlatform, updateSettings);

// ============================================================
// PARTNER AUTH ROUTES (separate JWT, role: "partner")
// ============================================================
app.post("/api/partner-auth/login", partnerLogin);
app.get("/api/partner-auth/me", authPartner, getPartnerMe);
app.put("/api/partner-auth/profile", authPartner, updatePartnerProfile);
app.post("/api/partner-auth/change-password", authPartner, changePartnerPassword);

// Avatar upload/delete (NEW)
app.post("/api/partner-auth/avatar", authPartner, upload.single("file"), uploadAvatar);
app.delete("/api/partner-auth/avatar", authPartner, deleteAvatar);

// ============================================================
// PARTNER DATA ROUTES (scoped to logged-in partner)
// ============================================================
app.get("/api/partner/dashboard", authPartner, cacheRoute({ name: "partner_dashboard", scope: "user", deps: ["plots", "payments", "notifications", "cows", "partners"], ttl: 60 }), getMyDashboard);

app.get("/api/partner/cows", authPartner, getMyCows);

app.get("/api/partner/plots", authPartner, getMyPlots);
app.get("/api/partner/plots/:id", authPartner, getMyPlotById);

app.get("/api/partner/transactions", authPartner, getMyTransactions);
app.get("/api/partner/documents", authPartner, getMyDocuments);
app.post("/api/partner/documents", authPartner, upload.single("file"), async (req, res, next) => {
  req.body.related_user_id = req.user.id;
  return uploadDocument(req, res, next);
});

// /mark-all-read MUST come before /:id/read (more specific routes first)
app.patch("/api/partner/notifications/mark-all-read", authPartner, markAllNotificationsRead);
app.get("/api/partner/notifications", authPartner, getMyNotifications);
app.patch("/api/partner/notifications/:id/read", authPartner, markNotificationRead);

app.post("/api/partner/visits", authPartner, scheduleVisit);
app.get("/api/partner/visits", authPartner, getMyVisits);
app.delete("/api/partner/visits/:id", authPartner, cancelVisit);

app.get("/api/partner/support", authPartner, getMySupportMessages);
app.post("/api/partner/support", authPartner, sendSupportMessage);

app.get("/api/partner/ownership-transfer", authPartner, getMyTransfers);
app.post("/api/partner/ownership-transfer", authPartner, requestOwnershipTransfer);
app.delete("/api/partner/ownership-transfer/:id", authPartner, cancelTransfer);

// ============================================================
// ERROR HANDLERS (must be last)
// ============================================================
app.use(notFound);
app.use(errorHandler);

// ============================================================
// START SERVER
// ============================================================

// A single failed promise outside a request (cron, DB hiccup) must not take
// the whole multi-tenant server down.
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});

const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, () => {
  console.log(`\n🚀 Server running on port ${PORT}`);
  startTrialExpiryCron();
  startTrialDeadlineWatcher();
});
attachRealtime(server);

// Graceful shutdown (SIGTERM / SIGINT): stop accepting connections, tell WebSocket clients to reconnect elsewhere,
// let in-flight requests finish (SHUTDOWN_GRACE_MS, default 15 s), then close the database pool and the cache.
// Exit code 0 = clean stop, 1 = forced after the grace period or a step failed.
{
  const graceMs = Number(process.env.SHUTDOWN_GRACE_MS) > 0 ? Number(process.env.SHUTDOWN_GRACE_MS) : 15000;
  installSignalHandlers(createGracefulShutdown({
    name: "api",
    graceMs,
    steps: [
      { label: "stop accepting requests and finish active ones", run: async () => { closeRealtime(); await closeHttpServer(server, { forceAfterMs: Math.max(1000, graceMs - 3000) }); } },
      { label: "close PostgreSQL pool", run: () => pool.end() },
      { label: "close cache connection", run: () => shutdownCache() },
    ],
  }));
}
