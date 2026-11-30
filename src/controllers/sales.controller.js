// import bcrypt from "bcryptjs";
// import crypto from "crypto";
// import mime from "mime-types";
// import { supabase } from "../config/supabase.js";
// import { wouldCreateCycle } from "../utils/hierarchy.js";
// import { resolveAdminUserId } from "./employee.controller.js";

// // The Sales module's "team" is employee_accounts — there is no separate
// // sales_team_members table anymore (it held the exact same people as
// // employee_accounts, just duplicated). Column names differ slightly from
// // this file's original sales_team_members-era contract, so they're
// // aliased in the select to keep the JSON response shape — and therefore
// // the Flutter SalesProvider/SalesTeamMember model — completely unchanged:
// //   phone_number  -> phone
// //   created_at    -> joined_at
// // `password` is deliberately excluded — never send a password hash to the
// // frontend, even hashed.
// const TEAM_SELECT = "id, name, role_title, branch, email, phone:phone_number, commission_rate, target, reports_to_id, admin_user_id, joined_at:created_at";

// const LEAD_DOCUMENTS_BUCKET = "lead-documents";

// // GET /api/sales/team
// export const getTeam = async (req, res, next) => {
//   try {
//     const { data, error } = await supabase
//       .from("employee_accounts")
//       .select(TEAM_SELECT)
//       .order("created_at", { ascending: false });
//     if (error) throw error;
//     res.status(200).json({ success: true, count: data.length, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // POST /api/sales/team
// // A holdover from the old sales_team_members-only flow, kept working for
// // the (currently hidden) Team tab — this now creates a full employee_accounts
// // login. Since that screen never collects a password (or, previously, even
// // required an email), both are generated when missing so this endpoint's
// // required fields stay exactly what they always were (name + roleTitle) —
// // employee_accounts' email UNIQUE NOT NULL constraint is an implementation
// // detail this endpoint absorbs, not something its caller needs to know about.
// export const addTeamMember = async (req, res, next) => {
//   try {
//     const { name, roleTitle, branch, email, phone, commissionRate, target, reportsToId } = req.body;
//     if (!name || !roleTitle) {
//       return res.status(400).json({ success: false, message: "name and roleTitle are required" });
//     }

//     const normalizedEmail = (email && email.trim() ? email : `${crypto.randomUUID()}@team.placeholder.local`).toLowerCase().trim();
//     const generatedPassword = crypto.randomBytes(16).toString("hex");
//     const hashedPassword = await bcrypt.hash(generatedPassword, 10);
//     const adminUserId = await resolveAdminUserId();

//     const { data, error } = await supabase
//       .from("employee_accounts")
//       .insert([{
//         name,
//         role_title: roleTitle,
//         branch: branch || null,
//         email: normalizedEmail,
//         password: hashedPassword,
//         phone_number: phone || null,
//         commission_rate: commissionRate ?? 1.0,
//         target: target ?? 0,
//         reports_to_id: reportsToId ?? null,
//         is_active: true,
//         admin_user_id: adminUserId,
//       }])
//       .select(TEAM_SELECT)
//       .single();

//     if (error) {
//       if (error.code === "23505") return res.status(409).json({ success: false, message: "This email is already in use" });
//       throw error;
//     }
//     res.status(201).json({ success: true, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // PUT /api/sales/team/:id
// export const updateTeamMember = async (req, res, next) => {
//   try {
//     const { id } = req.params;
//     const { target, commissionRate, reportsToId } = req.body;

//     const updates = {};
//     if (target !== undefined) updates.target = target;
//     if (commissionRate !== undefined) updates.commission_rate = commissionRate;

//     if (Object.prototype.hasOwnProperty.call(req.body, "reportsToId")) {
//       if (reportsToId === id) {
//         return res.status(400).json({ success: false, message: "An agent can't report to themselves" });
//       }
//       if (reportsToId) {
//         const { data: allRows, error: rowsError } = await supabase.from("employee_accounts").select("id, reports_to_id");
//         if (rowsError) throw rowsError;
//         if (wouldCreateCycle(allRows, id, reportsToId)) {
//           return res.status(400).json({ success: false, message: "That would create a reporting cycle" });
//         }
//       }
//       updates.reports_to_id = reportsToId ?? null;
//     }

//     const { data, error } = await supabase
//       .from("employee_accounts")
//       .update(updates)
//       .eq("id", id)
//       .select(TEAM_SELECT)
//       .maybeSingle();

//     if (error) throw error;
//     if (!data) return res.status(404).json({ success: false, message: "Team member not found" });
//     res.status(200).json({ success: true, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // DELETE /api/sales/team/:id
// // employee_accounts and sales_team_members are the same table now, so this
// // removes the underlying employee login entirely — same as deleting them
// // from the Employees screen.
// export const deleteTeamMember = async (req, res, next) => {
//   try {
//     const { data: existing, error: fetchError } = await supabase
//       .from("employee_accounts").select("id").eq("id", req.params.id).maybeSingle();
//     if (fetchError) throw fetchError;
//     if (!existing) return res.status(404).json({ success: false, message: "Team member not found" });

//     const { error } = await supabase.from("employee_accounts").delete().eq("id", req.params.id);
//     if (error) throw error;
//     res.status(200).json({ success: true, message: "Team member deleted" });
//   } catch (err) {
//     next(err);
//   }
// };

// // ── Leads ────────────────────────────────────────────────────────────────
// // sales_leads has no FK to employee_accounts (same reasoning as elsewhere
// // in this codebase — keeps a lead from erroring out if its agent is later
// // removed) — assigned_to_name is resolved and merged in JS instead.

// // GET /api/sales/leads
// export const getLeads = async (req, res, next) => {
//   try {
//     const { data: leads, error } = await supabase.from("sales_leads").select("*").order("created_at", { ascending: false });
//     if (error) throw error;

//     const { data: team, error: teamError } = await supabase.from("employee_accounts").select("id, name");
//     if (teamError) throw teamError;
//     const nameById = new Map((team ?? []).map((t) => [t.id, t.name]));

//     const leadIds = leads.map((l) => l.id);
//     const notesByLead = new Map();
//     if (leadIds.length > 0) {
//       const { data: notes, error: notesError } = await supabase
//         .from("sales_notes").select("*").in("lead_id", leadIds).order("created_at", { ascending: true });
//       if (notesError) throw notesError;
//       for (const n of notes) {
//         const list = notesByLead.get(n.lead_id) ?? [];
//         list.push(n);
//         notesByLead.set(n.lead_id, list);
//       }
//     }

//     const data = leads.map((l) => ({
//       ...l,
//       assigned_to_name: nameById.get(l.assigned_to_id) ?? null,
//       notes: notesByLead.get(l.id) ?? [],
//     }));

//     res.status(200).json({ success: true, count: data.length, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // POST /api/sales/leads
// export const createLead = async (req, res, next) => {
//   try {
//     const {
//       name, phone, email, project, budget, temperature, source, assignedToId, author,
//       marketValue, totalAmount, registrationCharges, stampDuty, userCharges,
//     } = req.body;
//     if (!name || !phone) {
//       return res.status(400).json({ success: false, message: "name and phone are required" });
//     }

//     // The deal-financials fields (market value, total amount, registration
//     // charges, stamp duty, user charges) are all optional — most leads are
//     // created before any of this is known — so each is only stored when
//     // actually provided, otherwise left null rather than defaulted to 0.
//     const toNullableNumber = (v) => (v === undefined || v === null || v === "" ? null : Number(v));

//     const { data: lead, error } = await supabase
//       .from("sales_leads")
//       .insert([{
//         name,
//         phone,
//         email: email || null,
//         project: project || null,
//         budget: Number(budget) || 0,
//         temperature: temperature || "new",
//         source: source || "Walk-in",
//         assigned_to_id: assignedToId || null,
//         status: "new",
//         market_value: toNullableNumber(marketValue),
//         total_amount: toNullableNumber(totalAmount),
//         registration_charges: toNullableNumber(registrationCharges),
//         stamp_duty: toNullableNumber(stampDuty),
//         user_charges: toNullableNumber(userCharges),
//       }])
//       .select("*")
//       .single();
//     if (error) throw error;

//     let agentName = null;
//     if (lead.assigned_to_id) {
//       const { data: agent } = await supabase.from("employee_accounts").select("name").eq("id", lead.assigned_to_id).maybeSingle();
//       agentName = agent?.name ?? null;
//     }

//     const { data: note, error: noteError } = await supabase
//       .from("sales_notes")
//       .insert([{ lead_id: lead.id, type: "note", text: `Lead created and assigned to ${agentName ?? "an agent"}.`, author: author || "Admin" }])
//       .select("*")
//       .single();
//     if (noteError) throw noteError;

//     res.status(201).json({ success: true, data: { ...lead, assigned_to_name: agentName, notes: [note] } });
//   } catch (err) {
//     next(err);
//   }
// };

// // POST /api/sales/leads/:id/document (multipart/form-data)
// // Kept separate from createLead so a plain lead can still be created with a
// // simple JSON request — the file (if any) is attached in a second step
// // right after, from the Add Lead dialog. See SalesProvider.addLead.
// export const uploadLeadDocument = async (req, res, next) => {
//   try {
//     const { id } = req.params;
//     if (!req.file) return res.status(400).json({ success: false, message: "file is required" });

//     const { data: existing, error: fetchError } = await supabase.from("sales_leads").select("id").eq("id", id).maybeSingle();
//     if (fetchError) throw fetchError;
//     if (!existing) return res.status(404).json({ success: false, message: "Lead not found" });

//     const filePath = `${Date.now()}_${req.file.originalname.replace(/\s+/g, "_")}`;
//     const contentType = mime.lookup(req.file.originalname) || req.file.mimetype;
//     const { error: uploadError } = await supabase.storage
//       .from(LEAD_DOCUMENTS_BUCKET)
//       .upload(filePath, req.file.buffer, { contentType, upsert: false });
//     if (uploadError) throw uploadError;

//     const { data: urlData } = supabase.storage.from(LEAD_DOCUMENTS_BUCKET).getPublicUrl(filePath);

//     const { data, error } = await supabase
//       .from("sales_leads")
//       .update({ document_url: urlData.publicUrl, document_file_name: req.file.originalname })
//       .eq("id", id)
//       .select("*")
//       .single();
//     if (error) throw error;

//     res.status(200).json({ success: true, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // PUT /api/sales/leads/:id
// export const updateLead = async (req, res, next) => {
//   try {
//     const { id } = req.params;
//     const { temperature, status, assignedToId, nextFollowUp } = req.body;

//     const updates = {};
//     if (temperature !== undefined) updates.temperature = temperature;
//     if (status !== undefined) updates.status = status;
//     if (Object.prototype.hasOwnProperty.call(req.body, "assignedToId")) updates.assigned_to_id = assignedToId;
//     if (Object.prototype.hasOwnProperty.call(req.body, "nextFollowUp")) updates.next_follow_up = nextFollowUp;

//     const { data, error } = await supabase.from("sales_leads").update(updates).eq("id", id).select("*").maybeSingle();
//     if (error) throw error;
//     if (!data) return res.status(404).json({ success: false, message: "Lead not found" });

//     res.status(200).json({ success: true, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // DELETE /api/sales/leads/:id
// export const deleteLead = async (req, res, next) => {
//   try {
//     const { data: existing, error: fetchError } = await supabase
//       .from("sales_leads").select("id").eq("id", req.params.id).maybeSingle();
//     if (fetchError) throw fetchError;
//     if (!existing) return res.status(404).json({ success: false, message: "Lead not found" });

//     await supabase.from("sales_notes").delete().eq("lead_id", req.params.id);
//     const { error } = await supabase.from("sales_leads").delete().eq("id", req.params.id);
//     if (error) throw error;

//     res.status(200).json({ success: true, message: "Lead deleted" });
//   } catch (err) {
//     next(err);
//   }
// };

// // POST /api/sales/leads/:id/notes
// export const addLeadNote = async (req, res, next) => {
//   try {
//     const { id } = req.params;
//     const { type, text, author } = req.body;
//     if (!text) return res.status(400).json({ success: false, message: "text is required" });

//     const { data, error } = await supabase
//       .from("sales_notes")
//       .insert([{ lead_id: id, type: type || "note", text, author: author || "Admin" }])
//       .select("*")
//       .single();
//     if (error) throw error;

//     res.status(201).json({ success: true, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // POST /api/sales/leads/:id/convert
// export const convertLeadToBooking = async (req, res, next) => {
//   try {
//     const { id } = req.params;
//     const { unitNo, amount, paymentPlan, author } = req.body;
//     if (!unitNo || amount === undefined || amount === null || !paymentPlan) {
//       return res.status(400).json({ success: false, message: "unitNo, amount and paymentPlan are required" });
//     }

//     const { data: lead, error: leadError } = await supabase.from("sales_leads").select("*").eq("id", id).maybeSingle();
//     if (leadError) throw leadError;
//     if (!lead) return res.status(404).json({ success: false, message: "Lead not found" });

//     let agentName = null;
//     if (lead.assigned_to_id) {
//       const { data: agent } = await supabase.from("employee_accounts").select("name").eq("id", lead.assigned_to_id).maybeSingle();
//       agentName = agent?.name ?? null;
//     }

//     const { data: booking, error: bookingError } = await supabase
//       .from("sales_bookings")
//       .insert([{
//         lead_id: lead.id,
//         lead_name: lead.name,
//         phone: lead.phone,
//         project: lead.project,
//         agent_id: lead.assigned_to_id,
//         agent_name: agentName,
//         unit_no: unitNo,
//         amount: Number(amount),
//         payment_plan: paymentPlan,
//       }])
//       .select("*")
//       .single();
//     if (bookingError) throw bookingError;

//     const { data: updatedLead, error: updateError } = await supabase
//       .from("sales_leads")
//       .update({ status: "booked", next_follow_up: null })
//       .eq("id", id)
//       .select("*")
//       .single();
//     if (updateError) throw updateError;

//     const { data: note, error: noteError } = await supabase
//       .from("sales_notes")
//       .insert([{ lead_id: id, type: "status_change", text: `Converted to booking — unit ${unitNo}, ₹${amount}.`, author: author || "Admin" }])
//       .select("*")
//       .single();
//     if (noteError) throw noteError;

//     res.status(201).json({ success: true, data: { lead: updatedLead, booking, note } });
//   } catch (err) {
//     next(err);
//   }
// };

// // ── Bookings ─────────────────────────────────────────────────────────────

// // GET /api/sales/bookings
// export const getBookings = async (req, res, next) => {
//   try {
//     const { data, error } = await supabase.from("sales_bookings").select("*").order("booked_at", { ascending: false });
//     if (error) throw error;
//     res.status(200).json({ success: true, count: data.length, data });
//   } catch (err) {
//     next(err);
//   }
// };
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { pool } from "../config/supabase.js";
import { tenantDb } from "../utils/tenantDb.js";
import { runList } from "../utils/pagination.js";
import { wouldCreateCycle } from "../utils/hierarchy.js";
import { resolveAdminUserId, callerCanManageEmployee } from "./employee.controller.js";
import { saveFile } from "../utils/localStorage.js";
import { isReservedRole, isStaffEmailTaken } from "../utils/staffIdentity.js";
import { disconnectUser } from "../realtime/hub.js";

// The Sales module's "team" is employee_accounts — there is no separate
// sales_team_members table anymore (it held the exact same people as
// employee_accounts, just duplicated). Column names differ slightly from
// this file's original sales_team_members-era contract, so they're
// aliased in the select to keep the JSON response shape — and therefore
// the Flutter SalesProvider/SalesTeamMember model — completely unchanged:
//   phone_number  -> phone
//   created_at    -> joined_at
// `password` is deliberately excluded — never send a password hash to the
// frontend, even hashed.
const TEAM_SELECT = "id, name, role_title, branch, email, phone:phone_number, commission_rate, target, reports_to_id, admin_user_id, joined_at:created_at";

// GET /api/sales/team
export const getTeam = (req, res, next) =>
  runList(req, res, next, {
    db: tenantDb, table: "employee_accounts", select: TEAM_SELECT,
    filters: { reports_to_id: { type: "uuid" }, branch: {}, role_title: {} },
    search: ["name", "email", "role_title", "branch", "phone_number"],
    sortable: { created_at: "created_at", name: "name", role_title: "role_title", branch: "branch" },
    defaultSort: { col: "created_at", dir: "desc" },
  });

// POST /api/sales/team
// A holdover from the old sales_team_members-only flow, kept working for
// the (currently hidden) Team tab — this now creates a full employee_accounts
// login. Since that screen never collects a password (or, previously, even
// required an email), both are generated when missing so this endpoint's
// required fields stay exactly what they always were (name + roleTitle) —
// employee_accounts' email UNIQUE NOT NULL constraint is an implementation
// detail this endpoint absorbs, not something its caller needs to know about.
export const addTeamMember = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { name, roleTitle, branch, email, phone, commissionRate, target, reportsToId } = req.body;
    if (!name || !roleTitle) {
      return res.status(400).json({ success: false, message: "name and roleTitle are required" });
    }
    if (isReservedRole(roleTitle)) {
      return res.status(400).json({ success: false, message: `"${roleTitle}" is a reserved role name` });
    }

    const normalizedEmail = (email && email.trim() ? email : `${crypto.randomUUID()}@team.placeholder.local`).toLowerCase().trim();
    if (await isStaffEmailTaken(normalizedEmail)) {
      return res.status(409).json({ success: false, message: "This email is already in use" });
    }
    const generatedPassword = crypto.randomBytes(16).toString("hex");
    const hashedPassword = await bcrypt.hash(generatedPassword, 10);
    const adminUserId = await resolveAdminUserId(req);

    const { data, error } = await db
      .from("employee_accounts")
      .insert([{
        name,
        role_title: roleTitle,
        branch: branch || null,
        email: normalizedEmail,
        password: hashedPassword,
        phone_number: phone || null,
        commission_rate: commissionRate ?? 1.0,
        target: target ?? 0,
        reports_to_id: reportsToId ?? null,
        is_active: true,
        admin_user_id: adminUserId,
      }])
      .select(TEAM_SELECT)
      .single();

    if (error) {
      if (error.code === "23505") return res.status(409).json({ success: false, message: "This email is already in use" });
      throw error;
    }
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// PUT /api/sales/team/:id
export const updateTeamMember = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { id } = req.params;
    const { target, commissionRate, reportsToId } = req.body;

    if (!(await callerCanManageEmployee(req, id))) {
      return res.status(403).json({ success: false, message: "You can only manage team members who report to you" });
    }

    const updates = {};
    if (target !== undefined) updates.target = target;
    if (commissionRate !== undefined) updates.commission_rate = commissionRate;

    if (Object.prototype.hasOwnProperty.call(req.body, "reportsToId")) {
      if (reportsToId === id) {
        return res.status(400).json({ success: false, message: "An agent can't report to themselves" });
      }
      if (reportsToId) {
        const { data: allRows, error: rowsError } = await db.from("employee_accounts").select("id, reports_to_id");
        if (rowsError) throw rowsError;
        if (wouldCreateCycle(allRows, id, reportsToId)) {
          return res.status(400).json({ success: false, message: "That would create a reporting cycle" });
        }
      }
      updates.reports_to_id = reportsToId ?? null;
    }

    const { data, error } = await db
      .from("employee_accounts")
      .update(updates)
      .eq("id", id)
      .select(TEAM_SELECT)
      .maybeSingle();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: "Team member not found" });
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/sales/team/:id
// employee_accounts and sales_team_members are the same table now, so this
// removes the underlying employee login entirely — same as deleting them
// from the Employees screen.
export const deleteTeamMember = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { data: existing, error: fetchError } = await db
      .from("employee_accounts").select("id").eq("id", req.params.id).maybeSingle();
    if (fetchError) throw fetchError;
    if (!existing) return res.status(404).json({ success: false, message: "Team member not found" });
    if (!(await callerCanManageEmployee(req, req.params.id))) {
      return res.status(403).json({ success: false, message: "You can only manage team members who report to you" });
    }

    const { error } = await db.from("employee_accounts").delete().eq("id", req.params.id);
    if (error) throw error;
    disconnectUser(req.tenantSchema, req.params.id);
    res.status(200).json({ success: true, message: "Team member deleted" });
  } catch (err) {
    next(err);
  }
};

// ── Leads ────────────────────────────────────────────────────────────────
// sales_leads has no FK to employee_accounts (same reasoning as elsewhere
// in this codebase — keeps a lead from erroring out if its agent is later
// removed) — assigned_to_name is resolved and merged in JS instead.

// GET /api/sales/leads
// Adds assigned_to_name and notes to the given leads (only the leads passed in, i.e. one page).
const enrichLeads = async (rq, leads) => {
  const db = tenantDb(rq);
  const { data: team, error: teamError } = await db.from("employee_accounts").select("id, name");
  if (teamError) throw teamError;
  const nameById = new Map((team ?? []).map((t) => [t.id, t.name]));
  const leadIds = leads.map((l) => l.id);
  const notesByLead = new Map();
  if (leadIds.length > 0) {
    const { data: notes, error: notesError } = await db
      .from("sales_notes").select("*").in("lead_id", leadIds).order("created_at", { ascending: true });
    if (notesError) throw notesError;
    for (const n of notes) {
      const list = notesByLead.get(n.lead_id) ?? [];
      list.push(n);
      notesByLead.set(n.lead_id, list);
    }
  }
  return leads.map((l) => ({
    ...l,
    assigned_to_name: nameById.get(l.assigned_to_id) ?? null,
    notes: notesByLead.get(l.id) ?? [],
  }));
};

// Query parameters (all optional, combinable, usable with cursor pagination):
//   status (normalised: new|contacted|site_visit|negotiation|booked|lost), temperature, source, project,
//   assigned_to_id, assigned_to_ids (comma list), dateFrom/dateTo (created_at),
//   openFollowUps=true (follow-up set, not booked/lost), nextFollowUpFrom (>=), nextFollowUpBefore (<),
//   search (name, phone, email, project; add search_fields=basic for name, phone, project only).
export const getLeads = (req, res, next) =>
  runList(req, res, next, {
    db: tenantDb, table: "sales_leads", select: "*",
    filters: {
      status: { type: "leadStatus" }, temperature: {}, source: {}, project: {}, assigned_to_id: { type: "uuid" },
      assigned_to_ids: { col: "assigned_to_id", type: "uuidList" },
      dateFrom: { col: "created_at", type: "dateFrom" }, dateTo: { col: "created_at", type: "dateTo" },
      openFollowUps: { col: "next_follow_up", type: "openFollowUps" },
      nextFollowUpFrom: { col: "next_follow_up", type: "dateFrom" },
      nextFollowUpBefore: { col: "next_follow_up", type: "dateBefore" },
    },
    search: String(req.query.search_fields || "") === "basic" ? ["name", "phone", "project"] : ["name", "phone", "email", "project"],
    sortable: { created_at: "created_at", name: "name", budget: "budget", next_follow_up: "next_follow_up", status: "status", temperature: "temperature" },
    defaultSort: { col: "created_at", dir: "desc" },
    // enrichment is computed only for the leads on the returned page
    transform: (leads, rq) => enrichLeads(rq, leads),
  });

// GET /api/sales/leads/:id — one lead with its notes (same shape as a list row)
export const getLeadById = async (req, res, next) => {
  try {
    const db = tenantDb(req);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
      return res.status(404).json({ success: false, message: "Lead not found" });
    }
    const { data, error } = await db.from("sales_leads").select("*").eq("id", req.params.id).maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: "Lead not found" });
    const [lead] = await enrichLeads(req, [data]);
    res.status(200).json({ success: true, data: lead });
  } catch (err) {
    next(err);
  }
};

// GET /api/sales/leads/summary — the figures the Sales screens used to compute from the full lead list.
// Exact (never estimated), one SQL statement, scoped to the caller's tenant schema.
//   { total, hot, by_status: { new, contacted, site_visit, negotiation, booked, lost },
//     by_agent: [{ agent_id, leads, site_visits }] }
// Status is normalised exactly like the app does (converted/closed -> booked, unknown/NULL -> new);
// site_visits = site_visit notes on the leads assigned to that agent.
export const getLeadsSummary = async (req, res, next) => {
  try {
    const schema = String(req.tenantSchema || "");
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error("Invalid tenant context");
    const S = `"${schema}"`;
    const norm = `(CASE WHEN lower(btrim(status)) IN ('new','contacted','site_visit','negotiation','booked','lost') THEN lower(btrim(status))
                        WHEN lower(btrim(status)) IN ('converted','closed') THEN 'booked' ELSE 'new' END)`;
    const [totals, statuses, agents] = await Promise.all([
      pool.query(`SELECT count(*)::int AS total, (count(*) FILTER (WHERE temperature = 'hot'))::int AS hot FROM ${S}.sales_leads`),
      pool.query(`SELECT ${norm} AS s, count(*)::int AS n FROM ${S}.sales_leads GROUP BY 1`),
      pool.query(
        `SELECT l.assigned_to_id AS agent_id, count(DISTINCT l.id)::int AS leads,
                (SELECT count(*)::int FROM ${S}.sales_notes n JOIN ${S}.sales_leads l2 ON l2.id = n.lead_id
                  WHERE n.type = 'site_visit' AND l2.assigned_to_id = l.assigned_to_id) AS site_visits
           FROM ${S}.sales_leads l WHERE l.assigned_to_id IS NOT NULL GROUP BY l.assigned_to_id`
      ),
    ]);
    const byStatus = { new: 0, contacted: 0, site_visit: 0, negotiation: 0, booked: 0, lost: 0 };
    for (const r of statuses.rows) byStatus[r.s] = r.n;
    res.status(200).json({
      success: true,
      data: { total: totals.rows[0].total, hot: totals.rows[0].hot, by_status: byStatus, by_agent: agents.rows },
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/sales/leads
export const createLead = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const {
      name, phone, email, project, budget, temperature, source, assignedToId, author,
      marketValue, totalAmount, registrationCharges, stampDuty, userCharges,
    } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ success: false, message: "name and phone are required" });
    }

    // The deal-financials fields (market value, total amount, registration
    // charges, stamp duty, user charges) are all optional — most leads are
    // created before any of this is known — so each is only stored when
    // actually provided, otherwise left null rather than defaulted to 0.
    const toNullableNumber = (v) => (v === undefined || v === null || v === "" ? null : Number(v));

    const { data: lead, error } = await db
      .from("sales_leads")
      .insert([{
        name,
        phone,
        email: email || null,
        project: project || null,
        budget: Number(budget) || 0,
        temperature: temperature || "new",
        source: source || "Walk-in",
        assigned_to_id: assignedToId || null,
        status: "new",
        market_value: toNullableNumber(marketValue),
        total_amount: toNullableNumber(totalAmount),
        registration_charges: toNullableNumber(registrationCharges),
        stamp_duty: toNullableNumber(stampDuty),
        user_charges: toNullableNumber(userCharges),
      }])
      .select("*")
      .single();
    if (error) throw error;

    let agentName = null;
    if (lead.assigned_to_id) {
      const { data: agent } = await db.from("employee_accounts").select("name").eq("id", lead.assigned_to_id).maybeSingle();
      agentName = agent?.name ?? null;
    }

    const { data: note, error: noteError } = await db
      .from("sales_notes")
      .insert([{ lead_id: lead.id, type: "note", text: `Lead created and assigned to ${agentName ?? "an agent"}.`, author: author || "Admin" }])
      .select("*")
      .single();
    if (noteError) throw noteError;

    res.status(201).json({ success: true, data: { ...lead, assigned_to_name: agentName, notes: [note] } });
  } catch (err) {
    next(err);
  }
};

// POST /api/sales/leads/:id/document (multipart/form-data)
// Kept separate from createLead so a plain lead can still be created with a
// simple JSON request — the file (if any) is attached in a second step
// right after, from the Add Lead dialog. See SalesProvider.addLead.
export const uploadLeadDocument = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { id } = req.params;
    if (!req.file) return res.status(400).json({ success: false, message: "file is required" });

    const { data: existing, error: fetchError } = await db.from("sales_leads").select("id").eq("id", id).maybeSingle();
    if (fetchError) throw fetchError;
    if (!existing) return res.status(404).json({ success: false, message: "Lead not found" });

    const documentUrl = await saveFile(req.file.buffer, req.tenantSchema, "leads", req.file.originalname);

    const { data, error } = await db
      .from("sales_leads")
      .update({ document_url: documentUrl, document_file_name: req.file.originalname })
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw error;

    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// PUT /api/sales/leads/:id
export const updateLead = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { id } = req.params;
    const { temperature, status, assignedToId, nextFollowUp } = req.body;

    const updates = {};
    if (temperature !== undefined) updates.temperature = temperature;
    if (status !== undefined) updates.status = status;
    if (Object.prototype.hasOwnProperty.call(req.body, "assignedToId")) updates.assigned_to_id = assignedToId;
    if (Object.prototype.hasOwnProperty.call(req.body, "nextFollowUp")) updates.next_follow_up = nextFollowUp;

    const { data, error } = await db.from("sales_leads").update(updates).eq("id", id).select("*").maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: "Lead not found" });

    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/sales/leads/:id
export const deleteLead = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { data: existing, error: fetchError } = await db
      .from("sales_leads").select("id").eq("id", req.params.id).maybeSingle();
    if (fetchError) throw fetchError;
    if (!existing) return res.status(404).json({ success: false, message: "Lead not found" });

    await db.from("sales_notes").delete().eq("lead_id", req.params.id);
    const { error } = await db.from("sales_leads").delete().eq("id", req.params.id);
    if (error) throw error;

    res.status(200).json({ success: true, message: "Lead deleted" });
  } catch (err) {
    next(err);
  }
};

// POST /api/sales/leads/:id/notes
// Activity types the Sales screen can log by hand ("status_change" entries are
// written by the app itself when the status changes / a lead is booked).
const NOTE_TYPES = ["note", "call", "whatsapp", "site_visit", "meeting", "status_change"];

export const addLeadNote = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { id } = req.params;
    const { type, author } = req.body;
    const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
    if (!text) return res.status(400).json({ success: false, message: "Please type what happened before saving" });
    if (text.length > 2000) return res.status(400).json({ success: false, message: "Activity note is too long (max 2000 characters)" });
    const noteType = type || "note";
    if (!NOTE_TYPES.includes(noteType)) return res.status(400).json({ success: false, message: `Unknown activity type "${noteType}"` });

    // sales_notes has no FK in tenant schemas, so check the lead really exists.
    const { data: lead, error: leadError } = await db.from("sales_leads").select("id").eq("id", id).maybeSingle();
    if (leadError) throw leadError;
    if (!lead) return res.status(404).json({ success: false, message: "Lead not found" });

    const { data, error } = await db
      .from("sales_notes")
      .insert([{ lead_id: id, type: noteType, text, author: (author || "").trim() || "Admin" }])
      .select("*")
      .single();
    if (error) throw error;

    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/sales/leads/:id/notes/:noteId — remove a mistaken activity entry.
// Automatic "status_change" entries are the lead's audit trail and can't be removed.
export const deleteLeadNote = async (req, res, next) => {
  try {
    const db = tenantDb(req);
    const { id, noteId } = req.params;

    const { data: note, error: fetchError } = await db
      .from("sales_notes").select("id, type").eq("id", noteId).eq("lead_id", id).maybeSingle();
    if (fetchError) throw fetchError;
    if (!note) return res.status(404).json({ success: false, message: "Activity entry not found" });
    if (note.type === "status_change") {
      return res.status(400).json({ success: false, message: "Status-change history can't be deleted" });
    }

    const { error } = await db.from("sales_notes").delete().eq("id", noteId).eq("lead_id", id);
    if (error) throw error;
    res.status(200).json({ success: true, message: "Activity entry deleted" });
  } catch (err) {
    next(err);
  }
};

// POST /api/sales/leads/:id/convert
export const convertLeadToBooking = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { id } = req.params;
    const { unitNo, amount, paymentPlan, author } = req.body;
    if (!unitNo || amount === undefined || amount === null || !paymentPlan) {
      return res.status(400).json({ success: false, message: "unitNo, amount and paymentPlan are required" });
    }

    const { data: lead, error: leadError } = await db.from("sales_leads").select("*").eq("id", id).maybeSingle();
    if (leadError) throw leadError;
    if (!lead) return res.status(404).json({ success: false, message: "Lead not found" });

    let agentName = null;
    if (lead.assigned_to_id) {
      const { data: agent } = await db.from("employee_accounts").select("name").eq("id", lead.assigned_to_id).maybeSingle();
      agentName = agent?.name ?? null;
    }

    const { data: booking, error: bookingError } = await db
      .from("sales_bookings")
      .insert([{
        lead_id: lead.id,
        lead_name: lead.name,
        phone: lead.phone,
        project: lead.project,
        agent_id: lead.assigned_to_id,
        agent_name: agentName,
        unit_no: unitNo,
        amount: Number(amount),
        payment_plan: paymentPlan,
      }])
      .select("*")
      .single();
    if (bookingError) throw bookingError;

    const { data: updatedLead, error: updateError } = await db
      .from("sales_leads")
      .update({ status: "booked", next_follow_up: null })
      .eq("id", id)
      .select("*")
      .single();
    if (updateError) throw updateError;

    const { data: note, error: noteError } = await db
      .from("sales_notes")
      .insert([{ lead_id: id, type: "status_change", text: `Converted to booking — unit ${unitNo}, ₹${amount}.`, author: author || "Admin" }])
      .select("*")
      .single();
    if (noteError) throw noteError;

    res.status(201).json({ success: true, data: { lead: updatedLead, booking, note } });
  } catch (err) {
    next(err);
  }
};

// ── Bookings ─────────────────────────────────────────────────────────────

// GET /api/sales/bookings
export const getBookings = (req, res, next) =>
  runList(req, res, next, {
    db: tenantDb, table: "sales_bookings", select: "*",
    filters: {
      agent_id: { type: "uuid" }, lead_id: { type: "uuid" }, project: {},
      dateFrom: { col: "booked_at", type: "dateFrom" }, dateTo: { col: "booked_at", type: "dateTo" },
    },
    search: ["lead_name", "phone", "project", "agent_name", "unit_no"],
    sortable: { booked_at: "booked_at", amount: "amount", lead_name: "lead_name", created_at: "created_at" },
    defaultSort: { col: "booked_at", dir: "desc" },
  });