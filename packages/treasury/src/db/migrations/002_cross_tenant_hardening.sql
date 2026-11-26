-- Phase 1 Cross-Tenant & Cross-Asset Foreign-Key Hardening
-- Ensures all nullable or secondary references cannot cross tenant or asset boundaries.

ALTER TABLE signing_requests
  ADD CONSTRAINT uq_signing_requests_id_tenant UNIQUE (id, tenant_id);

ALTER TABLE broadcast_attempts
  ADD CONSTRAINT fk_broadcast_attempts_signing_tenant
  FOREIGN KEY (signing_request_id, tenant_id)
  REFERENCES signing_requests (id, tenant_id);

ALTER TABLE journal_entries
  DROP CONSTRAINT IF EXISTS journal_entries_reverses_entry_id_fkey;

ALTER TABLE journal_entries
  ADD CONSTRAINT fk_journal_entries_reverses_same_tenant_asset
  FOREIGN KEY (reverses_entry_id, tenant_id, chain_id, token_address)
  REFERENCES journal_entries (id, tenant_id, chain_id, token_address);

ALTER TABLE ledger_accounts
  ADD CONSTRAINT fk_ledger_accounts_wallet_same_tenant
  FOREIGN KEY (wallet_id, tenant_id)
  REFERENCES wallets (id, tenant_id);

ALTER TABLE nonce_leases
  ADD CONSTRAINT fk_nonce_leases_wallet_same_tenant
  FOREIGN KEY (tenant_id, signer_address)
  REFERENCES wallets (tenant_id, address);

ALTER TABLE signing_requests
  ADD CONSTRAINT fk_signing_requests_wallet_same_tenant
  FOREIGN KEY (tenant_id, signer_address)
  REFERENCES wallets (tenant_id, address);

