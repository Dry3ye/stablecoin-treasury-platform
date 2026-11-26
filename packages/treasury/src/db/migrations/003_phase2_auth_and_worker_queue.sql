-- Phase 2: Tenant-scoped API authentication & durable transactional worker queue

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'service')),
  roles JSONB NOT NULL,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  revoked_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_api_keys_tenant_actor
  ON api_keys (tenant_id, actor_id);

CREATE TABLE IF NOT EXISTS worker_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  job_type TEXT NOT NULL CHECK (job_type IN ('submit_payment_intent', 'reconcile_payment_intent')),
  payment_intent_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'completed', 'dead_lettered')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  poll_count INTEGER NOT NULL DEFAULT 0 CHECK (poll_count >= 0),
  claimed_by TEXT NULL,
  claimed_at TIMESTAMPTZ NULL,
  lease_expires_at TIMESTAMPTZ NULL,
  run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error_code TEXT NULL,
  last_error_message TEXT NULL,
  completed_at TIMESTAMPTZ NULL,
  dead_lettered_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_worker_jobs_active_dedupe
  ON worker_jobs (tenant_id, dedupe_key)
  WHERE status IN ('pending', 'claimed');

CREATE INDEX IF NOT EXISTS ix_worker_jobs_claimable
  ON worker_jobs (status, run_after, created_at)
  WHERE status IN ('pending', 'claimed');

CREATE INDEX IF NOT EXISTS ix_worker_jobs_intent
  ON worker_jobs (tenant_id, payment_intent_id, created_at);
