// Super Admin's tenant-management API: list/create tenants, show each
// one's trial state, and the three actions that restore access
// (Extend / Renew / Upgrade). Every mutation writes an audit_log row and
// a notification row — nothing here ever touches a tenant's own schema,
// so no tenant's business data is ever at risk from these endpoints.
import { publicDb } from "../utils/tenantDb.js";
import { runList, runKeysetList, wantsCursor } from "../utils/pagination.js";
import { createTenantAdmin, TenantProvisioningError } from "../utils/tenantProvisioning.js";
import { sendSignupNotification } from "../utils/notifyEmail.js";
import {
  computeTrialStatus,
  getNotificationSettings,
  extendTrial,
  renewTenant,
  upgradeTenant,
  setTenantActive,
  TRIAL_TOTAL_DAYS,
} from "../utils/trialManagement.js";

const PUBLIC_FIELDS =
  "id, email, name, organization_name, tenant_schema, is_active, is_employee, created_at, " +
  "trial_started_at, trial_ends_at, is_subscribed, subscription_plan, trial_extension_count, upgraded_at";

// Mutations return the full admin_users row; never send the password hash out.
const withTrialStatus = async (row) => {
  const { password, ...safe } = row;
  const { status, daysLeft } = computeTrialStatus(safe, await getNotificationSettings());
  return { ...safe, trial_status: status, days_left: daysLeft };
};

// GET /api/platform/tenants
export const listTenants = (req, res, next) =>
  runList(req, res, next, {
    db: () => publicDb(), table: "admin_users", select: PUBLIC_FIELDS,
    scope: (q) => q.eq("is_employee", false),
    filters: { is_active: { type: "bool" }, is_subscribed: { type: "bool" }, subscription_plan: {} },
    search: ["name", "email", "organization_name", "tenant_schema"],
    sortable: { created_at: "created_at", name: "name", organization_name: "organization_name", trial_ends_at: "trial_ends_at" },
    defaultSort: { col: "created_at", dir: "desc" },
    transform: async (rows) => {
      const settings = await getNotificationSettings();
      return rows.map((t) => {
        const { status, daysLeft } = computeTrialStatus(t, settings);
        return { ...t, trial_status: status, days_left: daysLeft };
      });
    },
  });

// GET /api/platform/tenants/:id
export const getTenant = async (req, res, next) => {
  try {
    const settings = await getNotificationSettings();
    const { data, error } = await publicDb()
      .from("admin_users")
      .select(PUBLIC_FIELDS)
      .eq("id", req.params.id)
      .eq("is_employee", false)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: "Tenant not found" });

    const { status, daysLeft } = computeTrialStatus(data, settings);
    res.status(200).json({ success: true, data: { ...data, trial_status: status, days_left: daysLeft } });
  } catch (err) {
    next(err);
  }
};

// POST /api/platform/tenants — Super Admin creates a new Admin/tenant.
// Reuses the exact same provisioning path as public self-service signup
// (POST /api/auth/register): inserting into admin_users fires the existing
// tenant-schema trigger, and trial_started_at/trial_ends_at/subscription_plan
// are all set by column defaults — a fresh 15-day trial, every time.
export const createTenant = async (req, res, next) => {
  try {
    const { email, password, name, organization_name } = req.body;
    const tenant = await createTenantAdmin({
      email,
      password,
      name,
      organizationName: organization_name,
    });

    await publicDb().from("trial_audit_log").insert({
      admin_user_id: tenant.id,
      action: "tenant_created",
      performed_by: req.platformAdmin.id,
      performed_by_name: req.platformAdmin.name,
      new_state: {
        tenant_schema: tenant.tenant_schema,
        trial_ends_at: tenant.trial_ends_at,
        subscription_plan: tenant.subscription_plan,
      },
      note: `Created by ${req.platformAdmin.name} via Super Admin portal`,
    });

    sendSignupNotification({
      name: tenant.name,
      email: tenant.email,
      organization_name: tenant.organization_name || tenant.tenant_schema,
      req,
    });

    res.status(201).json({ success: true, data: await withTrialStatus(tenant) });
  } catch (err) {
    if (err instanceof TenantProvisioningError) {
      return res.status(err.statusCode).json({ success: false, message: err.message });
    }
    next(err);
  }
};

// POST /api/platform/tenants/:id/extend  { days?: number }
export const extendTenantTrial = async (req, res, next) => {
  try {
    const days = Number.isFinite(req.body?.days) ? Math.max(1, Math.floor(req.body.days)) : TRIAL_TOTAL_DAYS;
    const updated = await extendTrial(req.params.id, days, req.platformAdmin, req.body?.note);
    res.status(200).json({ success: true, data: await withTrialStatus(updated) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    next(err);
  }
};

// POST /api/platform/tenants/:id/renew  { note?: string }
export const renewTenantSubscription = async (req, res, next) => {
  try {
    const updated = await renewTenant(req.params.id, req.platformAdmin, req.body?.note);
    res.status(200).json({ success: true, data: await withTrialStatus(updated) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    next(err);
  }
};

// POST /api/platform/tenants/:id/upgrade  { plan: 'starter'|'growth'|'enterprise' }
export const upgradeTenantPlan = async (req, res, next) => {
  try {
    const { plan, note } = req.body || {};
    if (!plan) return res.status(400).json({ success: false, message: "plan is required" });
    const updated = await upgradeTenant(req.params.id, plan, req.platformAdmin, note);
    res.status(200).json({ success: true, data: await withTrialStatus(updated) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    next(err);
  }
};

// PATCH /api/platform/tenants/:id/active  { is_active: boolean }
// Manual account suspend/reactivate — independent of trial expiry, reuses
// the existing admin_users.is_active column already enforced at login.
export const setTenantActiveStatus = async (req, res, next) => {
  try {
    const { is_active } = req.body || {};
    if (typeof is_active !== "boolean") {
      return res.status(400).json({ success: false, message: "is_active must be true or false" });
    }
    const updated = await setTenantActive(req.params.id, is_active, req.platformAdmin, req.body?.note);
    res.status(200).json({ success: true, data: await withTrialStatus(updated) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    next(err);
  }
};

// GET /api/platform/tenants/:id/audit-log
const TENANT_AUDIT_SPEC = {
  db: () => publicDb(), table: "trial_audit_log", select: "*",
  prepare: async (rq, rs) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(rq.params.id))) {
      rs.status(400).json({ success: false, message: "Invalid tenant id" });
      return false;
    }
    return {};
  },
  scope: (q, rq) => q.eq("admin_user_id", rq.params.id),
  sortable: { created_at: "created_at" },
  defaultSort: { col: "created_at", dir: "desc" },
  pageSize: { default: 50, max: 200 },
  keyset: { col: "created_at", colType: "timestamptz", dir: "desc" },
  schema: () => "public",
  keysetScope: (rq) => [{ col: "admin_user_id", val: rq.params.id }],
  columns: "id, admin_user_id, action, performed_by, performed_by_name, previous_state, new_state, note, created_at",
  filters: { action: {} },
  search: ["action", "note", "performed_by_name"],
};
export const getTenantAuditLog = (req, res, next) =>
  wantsCursor(req.query) ? runKeysetList(req, res, next, TENANT_AUDIT_SPEC) : runList(req, res, next, TENANT_AUDIT_SPEC);

// GET /api/platform/tenants/:id/notifications
const TENANT_NOTIF_SPEC = {
  db: () => publicDb(), table: "trial_notifications", select: "*",
  prepare: async (rq, rs) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(rq.params.id))) {
      rs.status(400).json({ success: false, message: "Invalid tenant id" });
      return false;
    }
    return {};
  },
  scope: (q, rq) => q.eq("admin_user_id", rq.params.id),
  sortable: { created_at: "created_at" },
  defaultSort: { col: "created_at", dir: "desc" },
  pageSize: { default: 50, max: 200 },
  keyset: { col: "created_at", colType: "timestamptz", dir: "desc" },
  schema: () => "public",
  keysetScope: (rq) => [{ col: "admin_user_id", val: rq.params.id }],
  columns: "id, admin_user_id, notif_type, notif_date, channel, days_left, message, created_at",
  filters: { notif_type: {}, channel: {} },
  search: ["message", "notif_type"],
};
export const getTenantNotifications = (req, res, next) =>
  wantsCursor(req.query) ? runKeysetList(req, res, next, TENANT_NOTIF_SPEC) : runList(req, res, next, TENANT_NOTIF_SPEC);

// GET /api/platform/notifications — most recent notifications across ALL
// tenants, with tenant identity joined in, for the Super Admin's global feed.
export const getAllNotifications = (req, res, next) =>
  runList(req, res, next, {
    db: () => publicDb(), table: "trial_notifications",
    select: "*, admin_users:admin_user_id(email, name, organization_name, tenant_schema)",
    legacyMax: 100, // the global feed always returned the latest 100
    filters: { notif_type: {}, channel: {}, admin_user_id: { type: "uuid" } },
    search: ["message", "notif_type"],
    sortable: { created_at: "created_at" },
    defaultSort: { col: "created_at", dir: "desc" },
    pageSize: { default: 50, max: 200 },
  });

// GET /api/platform/admin-users — the Users tab's data source. Each
// admin_users row IS one tenant's org admin (one owner account per
// organization), so this is the same underlying data as listTenants()
// above, just reshaped for that screen's table/filters. admin_users.role
// is always the literal string "super_admin" (that tenant's own,
// unrelated-to-the-platform role name — see auth.controller.js) so it's
// relabeled "Org Admin" here for display, matching what it actually means
// from the Super Admin's point of view. No "last login" tracking exists
// anywhere in the schema, so created_at is used as the closest available
// proxy for "last active".
export const listAdminUsersView = (req, res, next) =>
  runList(req, res, next, {
    db: () => publicDb(), table: "admin_users",
    select: "id, name, email, organization_name, tenant_schema, is_active, created_at",
    scope: (q) => q.eq("is_employee", false),
    filters: { is_active: { type: "bool" } },
    search: ["name", "email", "organization_name", "tenant_schema"],
    sortable: { created_at: "created_at", name: "name", organization_name: "organization_name" },
    defaultSort: { col: "created_at", dir: "desc" },
    transform: (rows) => rows.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: "Org Admin",
      organization: u.organization_name || u.tenant_schema,
      is_active: u.is_active,
      last_active: u.created_at,
    })),
  });

// GET /api/platform/dashboard — replaces the Flutter app's mocked
// fetchDashboardSummary with real, live-computed counts.
export const getPlatformDashboard = async (req, res, next) => {
  try {
    const settings = await getNotificationSettings();
    const { data, error } = await publicDb()
      .from("admin_users")
      .select(PUBLIC_FIELDS)
      .eq("is_employee", false)
      .order("created_at", { ascending: false });
    if (error) throw error;

    const tenants = (data || []).map((t) => ({ ...t, ...computeTrialStatus(t, settings) }));
    const counts = { trial_active: 0, expiring_soon: 0, expired: 0, extended: 0, upgraded: 0 };
    for (const t of tenants) counts[t.status] = (counts[t.status] || 0) + 1;

    const { data: recentLog } = await publicDb()
      .from("trial_audit_log")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(10);

    res.status(200).json({
      success: true,
      data: {
        total_tenants: tenants.length,
        counts,
        recent_activity: recentLog || [],
      },
    });
  } catch (err) {
    next(err);
  }
};
