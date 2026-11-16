import { getTenantTrialSummary, TRIAL_STATUS } from "./trialManagement.js";
import { pool } from "../config/supabase.js";

const TTL_MS = 30_000;
const cache = new Map();

const BLOCKED = {
  suspended: {
    code: "TENANT_SUSPENDED",
    message: "Your organization's account has been suspended. Contact info@impacgo.com to restore access.",
  },
  expired: {
    code: "TRIAL_EXPIRED",
    message: "Your trial period has ended. Contact info@impacgo.com to resume your service.",
  },
};

// Does this tenant still exist? A login token keeps the tenant id it was
// issued with, so after a tenant is renamed or removed old sessions must be
// sent back to the login screen instead of hitting a missing schema.
const existsCache = new Map();
export const tenantExists = async (tenantSchema) => {
  if (!tenantSchema) return false;
  const hit = existsCache.get(tenantSchema);
  if (hit && hit.expires > Date.now()) return hit.exists;
  const { rows } = await pool.query("SELECT 1 FROM public.admin_users WHERE tenant_schema = $1 LIMIT 1", [tenantSchema]);
  const exists = rows.length > 0;
  existsCache.set(tenantSchema, { exists, expires: Date.now() + TTL_MS });
  return exists;
};

// Returns null when the organization may use the API, otherwise {code, message}.
export const getTenantBlock = async (tenantSchema) => {
  const hit = cache.get(tenantSchema);
  if (hit && hit.expires > Date.now()) return hit.block;

  const summary = await getTenantTrialSummary(tenantSchema);
  let block = null;
  if (!summary.is_active) block = BLOCKED.suspended;
  else if (summary.trial_status === TRIAL_STATUS.EXPIRED) block = BLOCKED.expired;

  cache.set(tenantSchema, { block, expires: Date.now() + TTL_MS });
  return block;
};

export const invalidateTenantBlock = (tenantSchema) => {
  if (tenantSchema) cache.delete(tenantSchema);
  else cache.clear();
};
