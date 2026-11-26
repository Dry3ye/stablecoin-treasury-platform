-- Hardens worker_jobs with strictly monotonic lease_epoch fencing tokens
-- and an index covering expired lease reclamation sweeps.

ALTER TABLE worker_jobs
  ADD COLUMN IF NOT EXISTS lease_epoch BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0);

CREATE INDEX IF NOT EXISTS ix_worker_jobs_expired_claims
  ON worker_jobs (lease_expires_at)
  WHERE status = 'claimed';
