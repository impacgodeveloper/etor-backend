-- Restores notifications_partner_id_idx1 in every tenant schema that has a notifications table.
BEGIN;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT schemaname AS s FROM pg_indexes WHERE tablename = 'notifications' AND indexname = 'notifications_partner_id_idx' LOOP
    EXECUTE format('CREATE INDEX IF NOT EXISTS notifications_partner_id_idx1 ON %I.notifications (partner_id)', r.s);
  END LOOP;
END $$;
COMMIT;
