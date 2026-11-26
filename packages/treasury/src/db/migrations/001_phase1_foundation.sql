-- Phase 1 Foundation Schema (PostgreSQL / PGlite compatible)
-- Enforces tenant isolation, asset identity (chain_id, token_address),
-- uint256-safe NUMERIC(78,0) amounts, idempotency digests, nonce leases,
-- pre-broadcast transaction persistence, append-only double-entry journals,
-- and same-transaction outbox events.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wallets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  label TEXT NOT NULL,
  address TEXT NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  signer_key_id TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, address),
  UNIQUE (id, tenant_id)
);

CREATE TABLE IF NOT EXISTS supported_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  chain_id BIGINT NOT NULL CHECK (chain_id > 0),
  token_address TEXT NOT NULL CHECK (token_address ~ '^0x[0-9a-f]{40}$'),
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  decimals INTEGER NOT NULL CHECK (decimals >= 0 AND decimals <= 18),
  finality_confirmations INTEGER NOT NULL CHECK (finality_confirmations >= 1 AND finality_confirmations <= 256),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, chain_id, token_address)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  tenant_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, scope, idempotency_key)
);

CREATE TABLE IF NOT EXISTS payment_intents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  wallet_id TEXT NOT NULL,
  chain_id BIGINT NOT NULL CHECK (chain_id > 0),
  token_address TEXT NOT NULL CHECK (token_address ~ '^0x[0-9a-f]{40}$'),
  recipient TEXT NOT NULL CHECK (recipient ~ '^0x[0-9a-f]{40}$'),
  amount NUMERIC(78, 0) NOT NULL CHECK (amount > 0),
  fee_policy JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'draft',
      'pending_approval',
      'approved',
      'signing',
      'signed',
      'submitted',
      'included',
      'finalized',
      'rejected',
      'expired',
      'failed',
      'unknown',
      'reorged'
    )
  ),
  payload_digest TEXT NOT NULL,
  approved_digest TEXT NULL,
  approved_by TEXT NULL,
  approved_at TIMESTAMPTZ NULL,
  rejected_reason TEXT NULL,
  created_by TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (wallet_id, tenant_id) REFERENCES wallets (id, tenant_id),
  FOREIGN KEY (tenant_id, chain_id, token_address) REFERENCES supported_assets (tenant_id, chain_id, token_address)
);

CREATE INDEX IF NOT EXISTS ix_payment_intents_tenant_status
  ON payment_intents (tenant_id, status);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  payment_intent_id TEXT NOT NULL,
  approver_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  payload_digest TEXT NOT NULL,
  reason TEXT NULL,
  invalidated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id)
);

CREATE INDEX IF NOT EXISTS ix_approvals_intent
  ON approvals (tenant_id, payment_intent_id, created_at);

CREATE TABLE IF NOT EXISTS signer_nonces (
  signer_address TEXT NOT NULL CHECK (signer_address ~ '^0x[0-9a-f]{40}$'),
  chain_id BIGINT NOT NULL CHECK (chain_id > 0),
  next_nonce BIGINT NOT NULL CHECK (next_nonce >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (signer_address, chain_id)
);

CREATE TABLE IF NOT EXISTS nonce_leases (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  signer_address TEXT NOT NULL CHECK (signer_address ~ '^0x[0-9a-f]{40}$'),
  chain_id BIGINT NOT NULL CHECK (chain_id > 0),
  nonce BIGINT NOT NULL CHECK (nonce >= 0),
  payment_intent_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'confirmed', 'released')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_nonce_leases_active_confirmed_nonce
  ON nonce_leases (signer_address, chain_id, nonce)
  WHERE status IN ('active', 'confirmed');

CREATE UNIQUE INDEX IF NOT EXISTS ux_nonce_leases_one_active_per_intent
  ON nonce_leases (payment_intent_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS signing_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  payment_intent_id TEXT NOT NULL,
  signer_address TEXT NOT NULL CHECK (signer_address ~ '^0x[0-9a-f]{40}$'),
  chain_id BIGINT NOT NULL CHECK (chain_id > 0),
  nonce BIGINT NOT NULL CHECK (nonce >= 0),
  payload_digest TEXT NOT NULL,
  tx_hash TEXT NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  signed_raw_tx TEXT NOT NULL CHECK (signed_raw_tx ~ '^0x([0-9a-f]{2})+$'),
  signed_tx_digest TEXT NOT NULL,
  signer_key_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('signed', 'superseded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, tx_hash),
  FOREIGN KEY (payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id)
);

CREATE TABLE IF NOT EXISTS broadcast_attempts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  payment_intent_id TEXT NOT NULL,
  signing_request_id TEXT NOT NULL UNIQUE REFERENCES signing_requests (id),
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  tx_hash TEXT NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  nonce BIGINT NOT NULL CHECK (nonce >= 0),
  max_fee_per_gas NUMERIC(78, 0) NOT NULL CHECK (max_fee_per_gas > 0),
  max_priority_fee_per_gas NUMERIC(78, 0) NOT NULL CHECK (max_priority_fee_per_gas >= 0),
  status TEXT NOT NULL CHECK (
    status IN (
      'persisted_before_broadcast',
      'broadcasting',
      'broadcasted',
      'uncertain_timeout',
      'included',
      'finalized',
      'reverted',
      'dropped',
      'replaced'
    )
  ),
  rpc_error_code TEXT NULL,
  rpc_error_message TEXT NULL,
  block_number BIGINT NULL,
  block_hash TEXT NULL CHECK (block_hash IS NULL OR block_hash ~ '^0x[0-9a-f]{64}$'),
  gas_used NUMERIC(78, 0) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (payment_intent_id, attempt_number),
  UNIQUE (tenant_id, tx_hash),
  FOREIGN KEY (payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id)
);

CREATE TABLE IF NOT EXISTS ledger_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  code TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('asset', 'liability', 'clearing', 'expense', 'equity')),
  chain_id BIGINT NOT NULL CHECK (chain_id > 0),
  token_address TEXT NOT NULL CHECK (token_address ~ '^0x[0-9a-f]{40}$'),
  wallet_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, code, chain_id, token_address),
  UNIQUE (id, tenant_id, chain_id, token_address)
);

CREATE TABLE IF NOT EXISTS journal_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  chain_id BIGINT NOT NULL CHECK (chain_id > 0),
  token_address TEXT NOT NULL CHECK (token_address ~ '^0x[0-9a-f]{40}$'),
  posting_tier TEXT NOT NULL CHECK (posting_tier IN ('provisional', 'finalized')),
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  reverses_entry_id TEXT NULL REFERENCES journal_entries (id),
  description TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (id, tenant_id, chain_id, token_address)
);

CREATE TABLE IF NOT EXISTS journal_lines (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  journal_entry_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  chain_id BIGINT NOT NULL CHECK (chain_id > 0),
  token_address TEXT NOT NULL CHECK (token_address ~ '^0x[0-9a-f]{40}$'),
  side TEXT NOT NULL CHECK (side IN ('debit', 'credit')),
  amount NUMERIC(78, 0) NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (journal_entry_id, tenant_id, chain_id, token_address)
    REFERENCES journal_entries (id, tenant_id, chain_id, token_address),
  FOREIGN KEY (account_id, tenant_id, chain_id, token_address)
    REFERENCES ledger_accounts (id, tenant_id, chain_id, token_address)
);

CREATE INDEX IF NOT EXISTS ix_journal_lines_account
  ON journal_lines (tenant_id, account_id);

CREATE INDEX IF NOT EXISTS ix_journal_lines_entry
  ON journal_lines (journal_entry_id);

CREATE OR REPLACE FUNCTION stp_prevent_journal_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Ledger immutability violation: % is forbidden on %; post a compensating reversal entry instead',
    TG_OP, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_journal_entries_immutable ON journal_entries;
CREATE TRIGGER trg_journal_entries_immutable
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW
  EXECUTE FUNCTION stp_prevent_journal_mutation();

DROP TRIGGER IF EXISTS trg_journal_lines_immutable ON journal_lines;
CREATE TRIGGER trg_journal_lines_immutable
  BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW
  EXECUTE FUNCTION stp_prevent_journal_mutation();

CREATE OR REPLACE FUNCTION stp_check_journal_entry_balanced() RETURNS TRIGGER AS $$
DECLARE
  target_entry_id TEXT;
  line_count INTEGER;
  debit_sum NUMERIC(78, 0);
  credit_sum NUMERIC(78, 0);
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    target_entry_id := NEW.id;
  ELSE
    target_entry_id := NEW.journal_entry_id;
  END IF;

  SELECT
    COUNT(*)::INTEGER,
    COALESCE(SUM(CASE WHEN side = 'debit' THEN amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN side = 'credit' THEN amount ELSE 0 END), 0)
  INTO line_count, debit_sum, credit_sum
  FROM journal_lines
  WHERE journal_entry_id = target_entry_id;

  IF line_count < 2 THEN
    RAISE EXCEPTION 'Unbalanced journal entry %: expected at least 2 lines, found %',
      target_entry_id, line_count;
  END IF;

  IF debit_sum <> credit_sum THEN
    RAISE EXCEPTION 'Unbalanced journal entry %: debits=% credits=%',
      target_entry_id, debit_sum, credit_sum;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_journal_entries_balanced_at_commit ON journal_entries;
CREATE CONSTRAINT TRIGGER trg_journal_entries_balanced_at_commit
  AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION stp_check_journal_entry_balanced();

DROP TRIGGER IF EXISTS trg_journal_lines_balanced_at_commit ON journal_lines;
CREATE CONSTRAINT TRIGGER trg_journal_lines_balanced_at_commit
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION stp_check_journal_entry_balanced();

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS ix_outbox_events_aggregate
  ON outbox_events (tenant_id, aggregate_type, aggregate_id, created_at);
