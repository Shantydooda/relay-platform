-- Pilot SQL editor fallback for docs/runbooks/Pilot-Agent-Buying-Switch-On.md, step 6.
-- Use this ONLY if you can't run: node services/pilot-api/scripts/database.cjs migrate
-- It applies services/application/migrations/005_row_level_security.sql exactly and
-- records it with the same checksum the app checks at startup. Safe to run twice:
-- the second run changes nothing. It stops without changing anything if the
-- earlier migrations (001 to 004) aren't there, so it can't run on the wrong database.
-- No secrets in this file.
BEGIN;

DO $$
BEGIN
  IF (SELECT count(*) FROM relay_private.schema_migrations
      WHERE name IN ('001_application.sql', '002_discovery_indexes.sql', '003_execution_index.sql', '004_spending_indexes.sql')) <> 4 THEN
    RAISE EXCEPTION 'Relay migrations 001 to 004 are not all applied here. Stop: this is not the pilot database, or it needs the normal migrate command.';
  END IF;
  IF EXISTS (SELECT 1 FROM relay_private.schema_migrations WHERE name = '005_row_level_security.sql' AND checksum <> '54f68be75afa282b287db28caa66155f7f6d9922d8e0f5090cace24ace51b4c5') THEN
    RAISE EXCEPTION '005_row_level_security.sql was recorded with a different checksum. Stop and ask for help.';
  END IF;
END
$$;

ALTER TABLE relay_private.relay_v1_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE relay_private.relay_v1_receipts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS relay_v1_documents_server_only ON relay_private.relay_v1_documents;
CREATE POLICY relay_v1_documents_server_only ON relay_private.relay_v1_documents
  FOR ALL TO PUBLIC
  USING (current_user NOT IN ('anon', 'authenticated', 'authenticator'))
  WITH CHECK (current_user NOT IN ('anon', 'authenticated', 'authenticator'));

DROP POLICY IF EXISTS relay_v1_receipts_server_only ON relay_private.relay_v1_receipts;
CREATE POLICY relay_v1_receipts_server_only ON relay_private.relay_v1_receipts
  FOR ALL TO PUBLIC
  USING (current_user NOT IN ('anon', 'authenticated', 'authenticator'))
  WITH CHECK (current_user NOT IN ('anon', 'authenticated', 'authenticator'));

INSERT INTO relay_private.schema_migrations (name, checksum)
VALUES ('005_row_level_security.sql', '54f68be75afa282b287db28caa66155f7f6d9922d8e0f5090cace24ace51b4c5')
ON CONFLICT (name) DO NOTHING;

COMMIT;

-- Check: this should list 005_row_level_security.sql last.
SELECT name, applied_at FROM relay_private.schema_migrations ORDER BY name;
