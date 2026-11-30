// import bcrypt from "bcryptjs";
// import { supabase } from "../config/supabase.js";
// import { ADMIN_ROLE, canCreateRole, getRequiredManagerRole, wouldCreateCycle } from "../utils/hierarchy.js";

// // admin_users holds ONLY the super-admin account(s). Every staff login
// // created via this controller lives in its own employee_accounts table, so
// // admin_users stays "admin data only". The two tables share the same login
// // endpoint (see auth.controller.js), so nothing about how a user logs in or
// // how permissions are enforced in the Flutter app changes.
// //
// // employee_accounts is also the Sales module's team-member table now —
// // sales.controller.js reads/writes the same rows directly (aliasing
// // phone_number → phone and created_at → joined_at to match its existing
// // response shape) instead of a separate sales_team_members table, so there
// // is nothing left to mirror here on create/update/delete.
// const EMPLOYEE_FIELDS = "id, email, name, role:role_title, allowed_modules, is_active, reports_to_id, created_at, contact_email, phone_number, admin_user_id";

// // Resolves whether the caller (from the JWT) is the super admin (admin_users)
// // or a staff login (employee_accounts) — the two tables that together make
// // up "who can log in". `role` is ADMIN_ROLE for the super admin, or the
// // employee's own role_title — used to enforce the hierarchy rules below.
// const _resolveCaller = async (callerId) => {
//   const { data: admin } = await supabase.from("admin_users").select("id").eq("id", callerId).maybeSingle();
//   if (admin) return { id: admin.id, isEmployee: false, role: ADMIN_ROLE };

//   const { data: employee } = await supabase.from("employee_accounts").select("id, role_title").eq("id", callerId).maybeSingle();
//   if (employee) return { id: employee.id, isEmployee: true, role: employee.role_title };

//   return null;
// };

// // An employee may only hand out modules they hold themselves — otherwise a
// President without e.g. Layouts could create (or edit) a subordinate with
// Layouts and act through that login. The owner can grant anything.
// Returns the offending module numbers (empty when the request is allowed).
const _modulesBeyondCaller = async (req, caller, requested) => {
  if (!caller?.isEmployee || !Array.isArray(requested)) return [];
  const { data: me } = await tenantDb(req)
    .from("employee_accounts").select("allowed_modules").eq("id", caller.id).maybeSingle();
  const mine = new Set((me?.allowed_modules ?? []).map((m) => Number(m)));
  return requested.map((m) => Number(m)).filter((m) => !mine.has(m));
};

// Every employee_accounts row records which super-admin account it belongs
// // under (admin_user_id) — this app only ever has one, so this always
// // resolves to that single admin_users row regardless of whether the actual
// // caller creating the employee is the admin themselves or another employee
// // further down the hierarchy (e.g. a Branch Manager creating a Sales
// // Manager still stamps the one super admin's id, not the Branch Manager's).
// // Exported since sales.controller.js needs the exact same resolution when
// // it creates/edits employee_accounts rows through its own team-member routes.
// export const resolveAdminUserId = async () => {
//   const { data } = await supabase.from("admin_users").select("id").limit(1).maybeSingle();
//   return data?.id ?? null;
// };

// // Looks up a candidate manager's own role, used to confirm they hold
// // exactly the role required by the hierarchy (e.g. a Sales Manager must
// // report to a Branch Manager, not just anyone).
// const _findEmployeeRole = async (id) => {
//   const { data } = await supabase.from("employee_accounts").select("id, role_title").eq("id", id).maybeSingle();
//   return data ?? null;
// };

// // GET /api/employees
// export const getAllEmployees = async (req, res, next) => {
//   try {
//     const { data, error } = await supabase
//       .from("employee_accounts")
//       .select(EMPLOYEE_FIELDS)
//       .order("created_at", { ascending: false });

//     if (error) throw error;
//     res.status(200).json({ success: true, count: data.length, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // POST /api/employees
// export const createEmployee = async (req, res, next) => {
//   try {
//     const { username, password, roleTitle, allowedModuleIndices, reportsToId, contactEmail, phoneNumber } = req.body;
//     if (!username || !password || !roleTitle || !contactEmail || !phoneNumber) {
//       return res.status(400).json({ success: false, message: "username, password, roleTitle, contactEmail and phoneNumber are required" });
//     }

//     const caller = await _resolveCaller(req.user.id);
//     let resolvedReportsTo = reportsToId ?? null;

//     // Strict hierarchy roles (President > Vice President > Branch Manager >
//     // Sales Manager > Sales Executive > Sales Associates) must report to
//     // someone holding exactly the role above them, and only a role that
//     // outranks the target may create it. Anything else (e.g. "Others") keeps
//     // the original, unrestricted behavior below.
//     const requiredManagerRole = getRequiredManagerRole(roleTitle);
//     if (requiredManagerRole) {
//       if (caller?.isEmployee === true && !canCreateRole(caller.role, roleTitle)) {
//         return res.status(403).json({ success: false, message: `Your role isn't authorized to create a ${roleTitle}.` });
//       }

//       if (requiredManagerRole === ADMIN_ROLE) {
//         // President reports directly to the super admin, not another
//         // employee row — ignore any reportsToId sent for this role.
//         resolvedReportsTo = null;
//       } else if (caller?.isEmployee === true && caller.role === requiredManagerRole) {
//         // The caller already holds the required manager role for this hire
//         // — resolved from their own session, never trusted from the body.
//         resolvedReportsTo = caller.id;
//       } else {
//         const manager = resolvedReportsTo ? await _findEmployeeRole(resolvedReportsTo) : null;
//         if (!manager || manager.role_title !== requiredManagerRole) {
//           return res.status(400).json({
//             success: false,
//             message: `A ${roleTitle} must report to a ${requiredManagerRole}.`,
//           });
//         }
//       }
//     } else if (caller?.isEmployee === true) {
//       // Unchanged legacy behavior for roles outside the strict hierarchy: a
//       // regular employee always becomes the new hire's manager, resolved
//       // from the caller's own session — never trusted from the request
//       // body. Only the super admin caller gets free choice of reportsToId.
//       resolvedReportsTo = caller.id;
//     }

//     const normalizedEmail = username.toLowerCase().trim();
//     const hashedPassword = await bcrypt.hash(password, 10);
//     const adminUserId = await resolveAdminUserId();

//     const { data, error } = await supabase
//       .from("employee_accounts")
//       .insert([{
//         email: normalizedEmail,
//         password: hashedPassword,
//         name: username.trim(),
//         role_title: roleTitle,
//         allowed_modules: allowedModuleIndices ?? [],
//         is_active: true,
//         reports_to_id: resolvedReportsTo,
//         contact_email: contactEmail.trim(),
//         phone_number: phoneNumber.trim(),
//         admin_user_id: adminUserId,
//       }])
//       .select(EMPLOYEE_FIELDS)
//       .single();

//     if (error) {
//       if (error.code === "23505") return res.status(409).json({ success: false, message: "This username is already in use" });
//       throw error;
//     }

//     res.status(201).json({ success: true, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // PUT /api/employees/:id
// export const updateEmployee = async (req, res, next) => {
//   try {
//     const { id } = req.params;
//     const { roleTitle, allowedModuleIndices, password } = req.body;

//     const { data: existing, error: fetchError } = await supabase
//       .from("employee_accounts").select("id, role_title, reports_to_id").eq("id", id).single();
//     if (fetchError || !existing) return res.status(404).json({ success: false, message: "Employee not found" });

//     const updates = {};
//     if (roleTitle !== undefined) updates.role_title = roleTitle;
//     if (allowedModuleIndices !== undefined) updates.allowed_modules = allowedModuleIndices;
//     if (password) updates.password = await bcrypt.hash(password, 10);

//     const touchesReportsTo = Object.prototype.hasOwnProperty.call(req.body, "reportsToId");
//     if (touchesReportsTo) {
//       const reportsToId = req.body.reportsToId;
//       if (reportsToId === id) {
//         return res.status(400).json({ success: false, message: "An employee can't report to themselves" });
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

//     // Same strict-hierarchy rule as createEmployee: whenever the resulting
//     // role (existing, or the one this request is changing it to) is one of
//     // the six ranked roles, its manager (existing, or the one this request
//     // is changing it to) must hold exactly the role above it.
//     const effectiveRole = roleTitle !== undefined ? roleTitle : existing.role_title;
//     const requiredManagerRole = getRequiredManagerRole(effectiveRole);
//     if (requiredManagerRole && (touchesReportsTo || roleTitle !== undefined)) {
//       const effectiveReportsTo = touchesReportsTo ? (req.body.reportsToId ?? null) : existing.reports_to_id;
//       if (requiredManagerRole === ADMIN_ROLE) {
//         if (effectiveReportsTo) {
//           return res.status(400).json({
//             success: false,
//             message: `A ${effectiveRole} must report directly to the admin, not another employee.`,
//           });
//         }
//       } else {
//         const manager = effectiveReportsTo ? await _findEmployeeRole(effectiveReportsTo) : null;
//         if (!manager || manager.role_title !== requiredManagerRole) {
//           return res.status(400).json({
//             success: false,
//             message: `A ${effectiveRole} must report to a ${requiredManagerRole}.`,
//           });
//         }
//       }
//     }

//     const { data, error } = await supabase
//       .from("employee_accounts")
//       .update(updates)
//       .eq("id", id)
//       .select(EMPLOYEE_FIELDS)
//       .single();

//     if (error) throw error;

//     res.status(200).json({ success: true, data });
//   } catch (err) {
//     next(err);
//   }
// };

// // DELETE /api/employees/:id
// export const deleteEmployee = async (req, res, next) => {
//   try {
//     const { data: existing, error: fetchError } = await supabase
//       .from("employee_accounts").select("id").eq("id", req.params.id).single();
//     if (fetchError || !existing) return res.status(404).json({ success: false, message: "Employee not found" });

//     const { error } = await supabase.from("employee_accounts").delete().eq("id", req.params.id);
//     if (error) throw error;

//     res.status(200).json({ success: true, message: "Employee deleted" });
//   } catch (err) {
//     next(err);
//   }
// };
import bcrypt from "bcryptjs";
import { tenantDb, publicDb } from "../utils/tenantDb.js";
import { runList, runKeysetList, wantsCursor } from "../utils/pagination.js";
import { isReservedRole, isStaffEmailTaken } from "../utils/staffIdentity.js";
import { disconnectUser } from "../realtime/hub.js";
import { pool } from "../config/supabase.js";
import { ADMIN_ROLE, canCreateRole, getRequiredManagerRole, wouldCreateCycle } from "../utils/hierarchy.js";

// admin_users holds ONLY the super-admin account(s). Every staff login
// created via this controller lives in its own employee_accounts table, so
// admin_users stays "admin data only". The two tables share the same login
// endpoint (see auth.controller.js), so nothing about how a user logs in or
// how permissions are enforced in the Flutter app changes.
//
// employee_accounts is also the Sales module's team-member table now —
// sales.controller.js reads/writes the same rows directly (aliasing
// phone_number → phone and created_at → joined_at to match its existing
// response shape) instead of a separate sales_team_members table, so there
// is nothing left to mirror here on create/update/delete.
const EMPLOYEE_FIELDS = "id, email, name, role:role_title, allowed_modules, is_active, reports_to_id, created_at, contact_email, phone_number, branch, commission_rate, target, admin_user_id";

// Resolves whether the caller (from the JWT) is the super admin (admin_users)
// or a staff login (employee_accounts) — the two tables that together make
// up "who can log in". `role` is ADMIN_ROLE for the super admin, or the
// employee's own role_title — used to enforce the hierarchy rules below.
const _resolveCaller = async (req) => {
  const db = tenantDb(req);
  const callerId = req.user.id;

  // admin_users only exists in public; scope it to the caller's own tenant.
  const { data: admin } = await publicDb()
    .from("admin_users")
    .select("id")
    .eq("id", callerId)
    .eq("tenant_schema", req.tenantSchema)
    .maybeSingle();
  if (admin) return { id: admin.id, isEmployee: false, role: ADMIN_ROLE };

  const { data: employee } = await db.from("employee_accounts").select("id, role_title").eq("id", callerId).maybeSingle();
  if (employee) return { id: employee.id, isEmployee: true, role: employee.role_title };

  return null;
};

// Every employee_accounts row records which super-admin account it belongs
// under (admin_user_id) — this app only ever has one, so this always
// resolves to that single admin_users row regardless of whether the actual
// caller creating the employee is the admin themselves or another employee
// further down the hierarchy (e.g. a Branch Manager creating a Sales
// Manager still stamps the one super admin's id, not the Branch Manager's).
// Exported since sales.controller.js needs the exact same resolution when
// it creates/edits employee_accounts rows through its own team-member routes.
// NOTE: now requires req (to resolve the tenant schema) — call sites in
// sales.controller.js need to pass req: resolveAdminUserId(req).
export const resolveAdminUserId = async (req) => {
  const { data } = await publicDb()
    .from("admin_users")
    .select("id")
    .eq("tenant_schema", req.tenantSchema)
    .eq("is_employee", false)
    .limit(1)
    .maybeSingle();
  return data?.id ?? null;
};

// Looks up a candidate manager's own role, used to confirm they hold
// exactly the role required by the hierarchy (e.g. a Sales Manager must
// report to a Branch Manager, not just anyone).
const _findEmployeeRole = async (req, id) => {
  const db = tenantDb(req);
  const { data } = await db.from("employee_accounts").select("id, role_title").eq("id", id).maybeSingle();
  return data ?? null;
};

// The owner can manage every employee; an employee can only manage people
// somewhere below them in the reporting chain (never themselves).
const _canManageEmployee = async (req, caller, targetId) => {
  if (!caller) return false;
  if (!caller.isEmployee) return true;
  if (caller.id === targetId) return false;
  const { data: rows } = await tenantDb(req).from("employee_accounts").select("id, reports_to_id");
  const byId = new Map((rows || []).map((r) => [r.id, r]));
  const seen = new Set();
  let current = byId.get(targetId)?.reports_to_id ?? null;
  while (current && !seen.has(current)) {
    if (current === caller.id) return true;
    seen.add(current);
    current = byId.get(current)?.reports_to_id ?? null;
  }
  return false;
};

export const callerCanManageEmployee = async (req, targetId) =>
  _canManageEmployee(req, await _resolveCaller(req), targetId);

// GET /api/employees/:id — profile, reporting line and activity for one employee.
export const getEmployeeById = async (req, res, next) => {
  try {
    const db = tenantDb(req);
    const { id } = req.params;

    const { data: employee, error } = await db
      .from("employee_accounts").select(EMPLOYEE_FIELDS).eq("id", id).maybeSingle();
    if (error) throw error;
    if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

    const schema = `"${String(req.tenantSchema).replace(/"/g, '""')}"`;
    const [{ data: people }, expenses, leads, bookings] = await Promise.all([
      db.from("employee_accounts").select("id, name, role:role_title, is_active, reports_to_id"),
      pool.query(
        `SELECT count(*)::int AS submitted,
                count(*) FILTER (WHERE status = 'pending')::int AS pending,
                COALESCE(sum(amount), 0)::float AS total_amount,
                COALESCE(sum(amount) FILTER (WHERE status IN ('approved','reimbursed')), 0)::float AS approved_amount,
                COALESCE(sum(amount) FILTER (WHERE status = 'reimbursed'), 0)::float AS reimbursed_amount
           FROM ${schema}.travel_expenses WHERE employee_id::text = $1`, [id]),
      pool.query(
        `SELECT count(*)::int AS assigned,
                count(*) FILTER (WHERE COALESCE(status,'new') NOT IN ('converted','lost','closed','booked'))::int AS open
           FROM ${schema}.sales_leads WHERE assigned_to_id::text = $1`, [id]),
      pool.query(
        `SELECT count(*)::int AS count, COALESCE(sum(amount), 0)::float AS value
           FROM ${schema}.sales_bookings WHERE agent_id::text = $1`, [id]),
    ]);

    const byId = new Map((people || []).map((p) => [p.id, p]));
    const brief = (p) => p && { id: p.id, name: p.name, role: p.role, is_active: p.is_active };

    res.status(200).json({
      success: true,
      data: {
        ...employee,
        manager: brief(byId.get(employee.reports_to_id)) || null,
        direct_reports: (people || []).filter((p) => p.reports_to_id === id).map(brief),
        can_manage: await _canManageEmployee(req, await _resolveCaller(req), id),
        stats: {
          expenses: expenses.rows[0],
          sales: { leads_assigned: leads.rows[0].assigned, open_leads: leads.rows[0].open, bookings: bookings.rows[0].count, booking_value: bookings.rows[0].value },
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/employees
export const getAllEmployees = (req, res, next) =>
  runList(req, res, next, {
    db: tenantDb, table: "employee_accounts", select: EMPLOYEE_FIELDS,
    filters: { is_active: { type: "bool" }, role: { col: "role_title" }, reports_to_id: { type: "uuid" }, branch: {} },
    search: ["name", "email", "contact_email", "phone_number", "role_title", "branch"],
    sortable: { created_at: "created_at", name: "name", role_title: "role_title", branch: "branch" },
    defaultSort: { col: "created_at", dir: "desc" },
  });

// POST /api/employees
export const createEmployee = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { username, password, roleTitle, allowedModuleIndices, reportsToId, contactEmail, phoneNumber } = req.body;
    if (!username || !password || !roleTitle || !contactEmail || !phoneNumber) {
      return res.status(400).json({ success: false, message: "username, password, roleTitle, contactEmail and phoneNumber are required" });
    }
    if (isReservedRole(roleTitle)) {
      return res.status(400).json({ success: false, message: `"${roleTitle}" is a reserved role name` });
    }
    if (await isStaffEmailTaken(username)) {
      return res.status(409).json({ success: false, message: "This username is already in use" });
    }

    const caller = await _resolveCaller(req);
    if (!caller) return res.status(403).json({ success: false, message: "Not allowed" });
    if ((await _modulesBeyondCaller(req, caller, allowedModuleIndices)).length) {
      return res.status(403).json({ success: false, message: "You can only grant modules you have access to yourself" });
    }
    let resolvedReportsTo = reportsToId ?? null;

    // Strict hierarchy roles (President > Vice President > Branch Manager >
    // Sales Manager > Sales Executive > Sales Associates) must report to
    // someone holding exactly the role above them, and only a role that
    // outranks the target may create it. Anything else (e.g. "Others") keeps
    // the original, unrestricted behavior below.
    const requiredManagerRole = getRequiredManagerRole(roleTitle);
    if (requiredManagerRole) {
      if (caller?.isEmployee === true && !canCreateRole(caller.role, roleTitle)) {
        return res.status(403).json({ success: false, message: `Your role isn't authorized to create a ${roleTitle}.` });
      }

      if (requiredManagerRole === ADMIN_ROLE) {
        // President reports directly to the super admin, not another
        // employee row — ignore any reportsToId sent for this role.
        resolvedReportsTo = null;
      } else if (caller?.isEmployee === true && caller.role === requiredManagerRole) {
        // The caller already holds the required manager role for this hire
        // — resolved from their own session, never trusted from the body.
        resolvedReportsTo = caller.id;
      } else {
        const manager = resolvedReportsTo ? await _findEmployeeRole(req, resolvedReportsTo) : null;
        if (!manager || manager.role_title !== requiredManagerRole) {
          return res.status(400).json({
            success: false,
            message: `A ${roleTitle} must report to a ${requiredManagerRole}.`,
          });
        }
      }
    } else if (caller?.isEmployee === true) {
      // Unchanged legacy behavior for roles outside the strict hierarchy: a
      // regular employee always becomes the new hire's manager, resolved
      // from the caller's own session — never trusted from the request
      // body. Only the super admin caller gets free choice of reportsToId.
      resolvedReportsTo = caller.id;
    }

    const normalizedEmail = username.toLowerCase().trim();
    const hashedPassword = await bcrypt.hash(password, 10);
    const adminUserId = await resolveAdminUserId(req);

    const { data, error } = await db
      .from("employee_accounts")
      .insert([{
        email: normalizedEmail,
        password: hashedPassword,
        name: username.trim(),
        role_title: roleTitle,
        allowed_modules: allowedModuleIndices ?? [],
        is_active: true,
        reports_to_id: resolvedReportsTo,
        contact_email: contactEmail.trim(),
        phone_number: phoneNumber.trim(),
        admin_user_id: adminUserId,
      }])
      .select(EMPLOYEE_FIELDS)
      .single();

    if (error) {
      if (error.code === "23505") return res.status(409).json({ success: false, message: "This username is already in use" });
      throw error;
    }

    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// PUT /api/employees/:id
export const updateEmployee = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { id } = req.params;
    const { roleTitle, allowedModuleIndices, password, isActive } = req.body;
    if (isActive !== undefined && typeof isActive !== "boolean") {
      return res.status(400).json({ success: false, message: "isActive must be true or false" });
    }

    const { data: existing, error: fetchError } = await db
      .from("employee_accounts").select("id, role_title, reports_to_id").eq("id", id).maybeSingle();
    if (fetchError || !existing) return res.status(404).json({ success: false, message: "Employee not found" });

    const caller = await _resolveCaller(req);
    if (!(await _canManageEmployee(req, caller, id))) {
      return res.status(403).json({ success: false, message: "You can only manage employees who report to you" });
    }
    if ((await _modulesBeyondCaller(req, caller, allowedModuleIndices)).length) {
      return res.status(403).json({ success: false, message: "You can only grant modules you have access to yourself" });
    }
    if (roleTitle !== undefined && isReservedRole(roleTitle)) {
      return res.status(400).json({ success: false, message: `"${roleTitle}" is a reserved role name` });
    }

    const updates = {};
    if (roleTitle !== undefined) updates.role_title = roleTitle;
    if (allowedModuleIndices !== undefined) updates.allowed_modules = allowedModuleIndices;
    if (password) updates.password = await bcrypt.hash(password, 10);
    if (isActive !== undefined) updates.is_active = isActive;

    // Contact and work details (the login username itself is not editable).
    const { contactEmail, phoneNumber, branch } = req.body;
    if (contactEmail !== undefined) {
      const email = String(contactEmail).trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: "Enter a valid contact email" });
      }
      updates.contact_email = email;
    }
    if (phoneNumber !== undefined) {
      const phone = String(phoneNumber).trim();
      if (!/^\+?[0-9 -]{7,15}$/.test(phone)) {
        return res.status(400).json({ success: false, message: "Enter a valid phone number" });
      }
      updates.phone_number = phone;
    }
    if (branch !== undefined) updates.branch = String(branch).trim() || null;
    for (const [key, column, max] of [["commissionRate", "commission_rate", 100], ["target", "target", Number.MAX_SAFE_INTEGER]]) {
      if (req.body[key] === undefined) continue;
      const n = Number(req.body[key]);
      if (!Number.isFinite(n) || n < 0 || n > max) {
        return res.status(400).json({ success: false, message: `${key} must be a number between 0 and ${max === 100 ? 100 : "any amount"}` });
      }
      updates[column] = n;
    }

    const touchesReportsTo = Object.prototype.hasOwnProperty.call(req.body, "reportsToId");
    if (touchesReportsTo) {
      const reportsToId = req.body.reportsToId;
      if (reportsToId === id) {
        return res.status(400).json({ success: false, message: "An employee can't report to themselves" });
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

    // Same strict-hierarchy rule as createEmployee: whenever the resulting
    // role (existing, or the one this request is changing it to) is one of
    // the six ranked roles, its manager (existing, or the one this request
    // is changing it to) must hold exactly the role above it.
    const effectiveRole = roleTitle !== undefined ? roleTitle : existing.role_title;
    const requiredManagerRole = getRequiredManagerRole(effectiveRole);
    if (requiredManagerRole && (touchesReportsTo || roleTitle !== undefined)) {
      const effectiveReportsTo = touchesReportsTo ? (req.body.reportsToId ?? null) : existing.reports_to_id;
      if (requiredManagerRole === ADMIN_ROLE) {
        if (effectiveReportsTo) {
          return res.status(400).json({
            success: false,
            message: `A ${effectiveRole} must report directly to the admin, not another employee.`,
          });
        }
      } else {
        const manager = effectiveReportsTo ? await _findEmployeeRole(req, effectiveReportsTo) : null;
        if (!manager || manager.role_title !== requiredManagerRole) {
          return res.status(400).json({
            success: false,
            message: `A ${effectiveRole} must report to a ${requiredManagerRole}.`,
          });
        }
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to update" });
    }

    const { data, error } = await db
      .from("employee_accounts")
      .update(updates)
      .eq("id", id)
      .select(EMPLOYEE_FIELDS)
      .single();

    if (error) throw error;
    if (isActive === false || password) disconnectUser(req.tenantSchema, id);

    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/employees/:id
export const deleteEmployee = async (req, res, next) => {
  try {
    const db = tenantDb(req);

    const { data: existing, error: fetchError } = await db
      .from("employee_accounts").select("id").eq("id", req.params.id).maybeSingle();
    if (fetchError || !existing) return res.status(404).json({ success: false, message: "Employee not found" });

    if (!(await _canManageEmployee(req, await _resolveCaller(req), req.params.id))) {
      return res.status(403).json({ success: false, message: "You can only manage employees who report to you" });
    }

    const { error } = await db.from("employee_accounts").delete().eq("id", req.params.id);
    if (error) throw error;
    disconnectUser(req.tenantSchema, req.params.id);

    res.status(200).json({ success: true, message: "Employee deleted" });
  } catch (err) {
    next(err);
  }
};