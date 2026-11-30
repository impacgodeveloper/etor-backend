-- Background export job tracking (one table per tenant schema).
--
-- FarmYieldIQ is schema-per-tenant: public.<table> is the template and every tenant schema holds its own copy
-- (new tenants are cloned with CREATE TABLE ... (LIKE public.<table> INCLUDING ALL); the existing event triggers
-- also replay a CREATE TABLE in public into the tenant schemas). This script is idempotent and does both steps
-- explicitly, so it is safe whether or not those triggers fire.
--
-- Applied with:  node scripts/export-jobs-migration.mjs --apply      (dry run without --apply)
-- Rolled back with: ... --direction=down --apply      (database/migrations/20261128_export_jobs_down.sql)
--
-- NOT applied to production. Apply there only with explicit approval.

CREATE TABLE IF NOT EXISTS public.export_jobs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by       uuid        NOT NULL,                    -- admin_users.id or employee_accounts.id (from the verified token)
  requested_by_type  text        NOT NULL DEFAULT 'admin',    -- 'admin' | 'employee'
  module             text        NOT NULL,                    -- e.g. 'payments'
  format             text        NOT NULL,                    -- 'xlsx' | 'csv'
  filters            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  filters_hash       text        NOT NULL,                    -- sha256 of module+format+canonical filters (duplicate guard)
  status             text        NOT NULL DEFAULT 'queued',
  progress           integer     NOT NULL DEFAULT 0,
  total_records      bigint,
  processed_records  bigint      NOT NULL DEFAULT 0,
  file_reference     text,                                    -- private storage key, never returned to clients
  file_size          bigint,
  error_message      text,                                    -- safe, generic text only
  attempts           integer     NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now(),
  started_at         timestamptz,
  completed_at       timestamptz,
  expires_at         timestamptz,
  CONSTRAINT export_jobs_status_chk   CHECK (status IN ('queued','processing','completed','failed','cancelled','expired')),
  CONSTRAINT export_jobs_format_chk   CHECK (format IN ('xlsx','csv')),
  CONSTRAINT export_jobs_progress_chk CHECK (progress BETWEEN 0 AND 100)
);

-- history (per user, newest first) and "all jobs of the tenant" for admins, both keyset-friendly
CREATE INDEX IF NOT EXISTS ix_export_jobs_user_created_id ON public.export_jobs (requested_by, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_export_jobs_created_id      ON public.export_jobs (created_at DESC, id DESC);
-- duplicate guard: one unfinished job per user + identical request (also closes the race between two simultaneous clicks)
CREATE UNIQUE INDEX IF NOT EXISTS ux_export_jobs_active   ON public.export_jobs (requested_by, filters_hash) WHERE status IN ('queued','processing');
-- retention sweep
CREATE INDEX IF NOT EXISTS ix_export_jobs_expiry          ON public.export_jobs (expires_at) WHERE status = 'completed';

-- every existing tenant schema (= any non-public schema that has a payments table).
-- NOTE: the event triggers that mirror a "CREATE TABLE public.x" into the tenant schemas copy the table with its
-- primary key only (the indexes above do not exist yet at that moment, and CREATE INDEX is not mirrored), so the
-- tenant indexes are created explicitly here. Tenants created later are cloned from public with INCLUDING ALL
-- and therefore get the indexes automatically.
DO $$
DECLARE s text;
BEGIN
  FOR s IN SELECT table_schema FROM information_schema.tables
           WHERE table_name = 'payments' AND table_schema <> 'public' AND table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I.export_jobs (LIKE public.export_jobs INCLUDING ALL)', s);
    EXECUTE format('CREATE INDEX IF NOT EXISTS ix_export_jobs_user_created_id ON %I.export_jobs (requested_by, created_at DESC, id DESC)', s);
    EXECUTE format('CREATE INDEX IF NOT EXISTS ix_export_jobs_created_id ON %I.export_jobs (created_at DESC, id DESC)', s);
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS ux_export_jobs_active ON %I.export_jobs (requested_by, filters_hash) WHERE status IN (''queued'',''processing'')', s);
    EXECUTE format('CREATE INDEX IF NOT EXISTS ix_export_jobs_expiry ON %I.export_jobs (expires_at) WHERE status = ''completed''', s);
  END LOOP;
END $$;
