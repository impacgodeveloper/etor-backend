-- Rollback of 20261128_export_jobs_up.sql: drops the export job history tables (all tenants + the public template).
-- This deletes export job HISTORY only (not the generated files, not any business data).
DO $$
DECLARE s text;
BEGIN
  FOR s IN SELECT table_schema FROM information_schema.tables
           WHERE table_name = 'export_jobs' AND table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('DROP TABLE IF EXISTS %I.export_jobs', s);
  END LOOP;
END $$;
