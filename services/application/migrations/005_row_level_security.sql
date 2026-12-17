-- Agents hiring agents on the pilot (build contract §11, §13.6). Test balances,
-- ledger entries, holds, mandates, approvals, negotiation rows, OAuth clients,
-- codes, buyer-token hashes and AI connections are documents in
-- relay_v1_documents (kinds buyer-balance, ledger-entry, balance-hold, mandate,
-- mandate-approval, buying-event, negotiation-index, oauth-client, oauth-code,
-- oauth-consent, buyer-token, ai-connection), and their idempotent command
-- results are rows in relay_v1_receipts. They need no new table or index: every
-- read goes through the primary key or the existing (kind, owner_id, id) and
-- (kind, tenant_id, id) indexes.
--
-- Defence in depth before that data is stored on a hosted database: row-level
-- security on both tables. The schema is already closed to PUBLIC, anon and
-- authenticated; with RLS on, even a mistaken GRANT to a Supabase API role
-- returns no rows. The table owner (the migrator, or Supabase's postgres role)
-- is unaffected, and the restricted local runtime role keeps access through the
-- policy below. Idempotent: safe to run again.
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
