import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import {
  BroadcastRecoveryService,
  HttpJsonRpcEvmAdapter,
  LedgerService,
  LocalTestExternalSigner,
  NonceCoordinator,
  PaymentBroadcaster,
  PaymentIntentService,
  PgDatabaseClient,
} from '@stp/treasury';
import { WorkerJobQueue } from './job-queue.js';
import { TreasuryWorker } from './worker-runner.js';

export interface StandaloneWorkerEnv {
  readonly databaseUrl: string;
  readonly evmRpcUrl: string;
  readonly signerKeys: Readonly<Record<string, Hex>>;
  readonly workerId?: string;
  readonly leaseDurationMs?: number;
  readonly pollIntervalMs?: number;
  readonly reconcilePollDelayMs?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxReconcilePolls?: number;
}

export async function runStandaloneWorkerProcess(env: StandaloneWorkerEnv): Promise<void> {
  const db = new PgDatabaseClient(env.databaseUrl);
  const rpc = new HttpJsonRpcEvmAdapter(env.evmRpcUrl);
  const signer = new LocalTestExternalSigner(env.signerKeys);
  const paymentService = new PaymentIntentService(db);
  const ledgerService = new LedgerService(db);
  const nonceCoordinator = new NonceCoordinator();
  const queue = new WorkerJobQueue(db);
  const broadcaster = new PaymentBroadcaster({
    db,
    paymentService,
    nonceCoordinator,
    signer,
    rpc,
  });
  const recovery = new BroadcastRecoveryService(
    db,
    paymentService,
    ledgerService,
    nonceCoordinator,
    rpc,
  );

  const worker = new TreasuryWorker({
    ...(env.workerId ? { workerId: env.workerId } : {}),
    queue,
    paymentService,
    broadcaster,
    recovery,
    leaseDurationMs: env.leaseDurationMs ?? 30_000,
    pollIntervalMs: env.pollIntervalMs ?? 25,
    reconcilePollDelayMs: env.reconcilePollDelayMs ?? 25,
    baseRetryDelayMs: env.baseRetryDelayMs ?? 25,
    maxReconcilePolls: env.maxReconcilePolls ?? 100,
    onJobProcessed: (evt) => {
      process.stdout.write(
        `${JSON.stringify({ event: 'worker_job_processed', workerId: evt.workerId, jobId: evt.job.id, outcome: evt.outcome })}\n`,
      );
    },
    onError: (err) => {
      process.stderr.write(
        `${JSON.stringify({ event: 'worker_error', workerId: worker.workerId, message: err instanceof Error ? err.message : String(err) })}\n`,
      );
    },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await worker.stop();
    await db.close();
    process.stdout.write(
      `${JSON.stringify({ event: 'worker_stopped', workerId: worker.workerId, signal })}\n`,
    );
    process.exit(0);
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });

  worker.start();
  process.stdout.write(
    `${JSON.stringify({ event: 'worker_started', workerId: worker.workerId })}\n`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isEntrypoint) {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const evmRpcUrl = process.env.EVM_RPC_URL?.trim();
  const signerKeysRaw = process.env.SIGNER_KEYS_JSON?.trim();

  if (!databaseUrl || !evmRpcUrl || !signerKeysRaw) {
    process.stderr.write(
      'Missing required environment variables: DATABASE_URL, EVM_RPC_URL, SIGNER_KEYS_JSON\n',
    );
    process.exit(1);
  }

  const signerKeys = JSON.parse(signerKeysRaw) as Record<string, Hex>;
  const parseOptInt = (v: string | undefined) => (v !== undefined ? Number.parseInt(v, 10) : undefined);

  const workerId = process.env.WORKER_ID?.trim();
  const leaseDurationMs = parseOptInt(process.env.LEASE_DURATION_MS);
  const pollIntervalMs = parseOptInt(process.env.POLL_INTERVAL_MS);
  const reconcilePollDelayMs = parseOptInt(process.env.RECONCILE_POLL_DELAY_MS);
  const baseRetryDelayMs = parseOptInt(process.env.BASE_RETRY_DELAY_MS);
  const maxReconcilePolls = parseOptInt(process.env.MAX_RECONCILE_POLLS);

  void runStandaloneWorkerProcess({
    databaseUrl,
    evmRpcUrl,
    signerKeys,
    ...(workerId ? { workerId } : {}),
    ...(leaseDurationMs !== undefined ? { leaseDurationMs } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    ...(reconcilePollDelayMs !== undefined ? { reconcilePollDelayMs } : {}),
    ...(baseRetryDelayMs !== undefined ? { baseRetryDelayMs } : {}),
    ...(maxReconcilePolls !== undefined ? { maxReconcilePolls } : {}),
  });
}
