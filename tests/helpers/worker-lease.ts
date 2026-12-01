import type { QueryExecutor } from '@stp/treasury';

export async function expireWorkerLease(db: QueryExecutor, jobId: string, workerId: string): Promise<void> {
  const result = await db.query(
    `UPDATE worker_jobs
     SET lease_expires_at = date_trunc('milliseconds', clock_timestamp())
     WHERE id = $1 AND claimed_by = $2 AND status = 'claimed'`,
    [jobId, workerId],
  );
  if (result.rowCount !== 1) {
    throw new Error(`Worker ${workerId} does not hold a claim on job ${jobId}`);
  }
}
