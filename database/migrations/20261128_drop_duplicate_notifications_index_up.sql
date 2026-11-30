-- Drops the duplicate single-column index notifications_partner_id_idx1 in every tenant schema.
-- It is byte-for-byte the same definition as notifications_partner_id_idx (btree (partner_id)) and has 0 scans.
-- Only drops when the identical twin exists, so the partner_id lookup is never left without an index.
BEGIN;
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT d.schemaname AS s
      FROM pg_indexes d
      JOIN pg_indexes k ON k.schemaname = d.schemaname AND k.tablename = d.tablename AND k.indexname = 'notifications_partner_id_idx'
     WHERE d.tablename = 'notifications' AND d.indexname = 'notifications_partner_id_idx1'
       AND regexp_replace(d.indexdef, 'INDEX \S+ ', 'INDEX x ') = regexp_replace(k.indexdef, 'INDEX \S+ ', 'INDEX x ')
  LOOP
    EXECUTE format('DROP INDEX %I.notifications_partner_id_idx1', r.s);
    RAISE NOTICE 'dropped %.notifications_partner_id_idx1', r.s;
  END LOOP;
END $$;
COMMIT;
