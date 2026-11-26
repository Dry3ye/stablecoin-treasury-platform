import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  ApiApprovePaymentIntentBodySchema,
  ApiBalancesQuerySchema,
  ApiCreatePaymentIntentBodySchema,
  ApiRejectPaymentIntentBodySchema,
  ApiRequestApprovalBodySchema,
  ApiSubmitPaymentIntentBodySchema,
  ValidationError,
  toAccountBalanceDto,
  toApprovalDto,
  toBroadcastAttemptDto,
  toJournalEntryDto,
  toPaymentIntentDto,
  toSigningRequestDto,
} from '@stp/contracts';
import type {
  AuthService,
  DatabaseClient,
  LedgerService,
  PaymentBroadcaster,
  PaymentIntentService,
} from '@stp/treasury';
import type { WorkerJobQueue } from '@stp/worker';
import { mapErrorToHttp } from './http-errors.js';

const MAX_BODY_BYTES = 1_048_576;

export interface ApiRequestLogEvent {
  readonly correlationId: string;
  readonly method: string;
  readonly path: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly tenantId?: string;
  readonly actorId?: string;
}

export interface CreateTreasuryApiServerOptions {
  readonly db: DatabaseClient;
  readonly authService: AuthService;
  readonly paymentService: PaymentIntentService;
  readonly ledgerService: LedgerService;
  readonly jobQueue: WorkerJobQueue;
  readonly broadcaster: PaymentBroadcaster;
  readonly host?: string;
  readonly port?: number;
  readonly onRequestLog?: (event: ApiRequestLogEvent) => void;
}

export interface RunningTreasuryApiServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  close(): Promise<void>;
}

async function readJsonBody(req: IncomingMessage, options: { allowEmpty?: boolean } = {}): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new ValidationError(`Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    if (options.allowEmpty) {
      return {};
    }
    throw new ValidationError('Request JSON body is required');
  }

  const contentType = req.headers['content-type'];
  if (!contentType || !contentType.toLowerCase().includes('application/json')) {
    throw new ValidationError('Content-Type must be application/json');
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ValidationError('Malformed JSON request body');
  }
}

function getRequiredIdempotencyKey(req: IncomingMessage): string {
  const raw = req.headers['idempotency-key'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val || val.trim().length === 0 || val.trim().length > 255) {
    throw new ValidationError('Missing or invalid Idempotency-Key header (1-255 characters required)');
  }
  return val.trim();
}

function sendJson(res: ServerResponse, statusCode: number, correlationId: string, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'x-correlation-id': correlationId,
    'cache-control': 'no-store',
  });
  res.end(body);
}

export async function createTreasuryApiServer(
  options: CreateTreasuryApiServerOptions,
): Promise<RunningTreasuryApiServer> {
  const host = options.host ?? '0.0.0.0';
  const requestedPort = options.port ?? 0;

  const server = createServer(async (req, res) => {
    const startMs = Date.now();
    const headerCorr = req.headers['x-correlation-id'];
    const correlationId =
      (Array.isArray(headerCorr) ? headerCorr[0] : headerCorr)?.trim() || `corr_${randomUUID()}`;
    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = parsedUrl.pathname;

    let logTenantId: string | undefined;
    let logActorId: string | undefined;

    const finalize = (statusCode: number, body: unknown) => {
      sendJson(res, statusCode, correlationId, body);
      options.onRequestLog?.({
        correlationId,
        method,
        path: pathname,
        statusCode,
        durationMs: Date.now() - startMs,
        ...(logTenantId !== undefined ? { tenantId: logTenantId } : {}),
        ...(logActorId !== undefined ? { actorId: logActorId } : {}),
      });
    };

    try {
      if (method === 'GET' && pathname === '/healthz') {
        finalize(200, { status: 'ok', phase: 2, liveNetworksEnabled: false });
        return;
      }

      if (method === 'GET' && pathname === '/readyz') {
        await options.db.query('SELECT 1 AS ready');
        finalize(200, { status: 'ready', database: options.db.dialect });
        return;
      }

      // Authenticate all /v1/* endpoints
      const authHeader = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization;
      const principal = await options.authService.authenticateBearerHeader(authHeader);
      logTenantId = principal.tenantId;
      logActorId = principal.actorId;

      if (method === 'POST' && pathname === '/v1/payment-intents') {
        options.authService.assertHasRole(principal, 'payment:create');
        const idempotencyKey = getRequiredIdempotencyKey(req);
        const rawBody = await readJsonBody(req);
        const body = ApiCreatePaymentIntentBodySchema.parse(rawBody);
        const tenantId = options.authService.assertTenantMatch(principal, body.tenantId);

        const { intent, created } = await options.paymentService.createPaymentIntent({
          tenantId,
          walletId: body.walletId,
          chainId: body.chainId,
          tokenAddress: body.tokenAddress,
          recipient: body.recipient,
          amount: body.amount,
          feePolicy: body.feePolicy,
          expiresAt: body.expiresAt,
          createdBy: principal.actorId,
          idempotencyKey,
          autoSubmitForApproval: body.submitForApproval ?? true,
        });

        finalize(created ? 201 : 200, {
          data: {
            intent: toPaymentIntentDto(intent),
          },
          replayed: !created,
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/payment-intents') {
        options.authService.assertHasRole(principal, 'payment:read');
        const queryTenant = parsedUrl.searchParams.get('tenantId') ?? undefined;
        const tenantId = options.authService.assertTenantMatch(principal, queryTenant);
        const walletId = parsedUrl.searchParams.get('walletId') ?? undefined;
        const intents = await options.paymentService.listPaymentIntents(
          tenantId,
          walletId !== undefined ? { walletId } : {},
        );
        finalize(200, {
          data: {
            intents: intents.map(toPaymentIntentDto),
          },
        });
        return;
      }

      const requestApprovalMatch = /^\/v1\/payment-intents\/([^/]+)\/request-approval$/.exec(pathname);
      if (method === 'POST' && requestApprovalMatch?.[1]) {
        options.authService.assertHasRole(principal, 'payment:create');
        const paymentIntentId = decodeURIComponent(requestApprovalMatch[1]);
        const rawBody = await readJsonBody(req);
        const body = ApiRequestApprovalBodySchema.parse(rawBody);
        const tenantId = options.authService.assertTenantMatch(principal, body.tenantId);

        const updated = await options.paymentService.submitForApproval(
          tenantId,
          paymentIntentId,
          body.expectedVersion,
        );
        finalize(200, {
          data: {
            intent: toPaymentIntentDto(updated),
          },
        });
        return;
      }

      const approveMatch = /^\/v1\/payment-intents\/([^/]+)\/approve$/.exec(pathname);
      if (method === 'POST' && approveMatch?.[1]) {
        options.authService.assertHasRole(principal, 'payment:approve');
        const paymentIntentId = decodeURIComponent(approveMatch[1]);
        const idempotencyKey = getRequiredIdempotencyKey(req);
        const rawBody = await readJsonBody(req);
        const body = ApiApprovePaymentIntentBodySchema.parse(rawBody);
        const tenantId = options.authService.assertTenantMatch(principal, body.tenantId);

        const resApprove = await options.paymentService.approvePaymentIntent({
          tenantId,
          paymentIntentId,
          approverId: principal.actorId,
          expectedPayloadDigest: body.expectedPayloadDigest,
          expectedVersion: body.expectedVersion,
          idempotencyKey,
        });

        finalize(200, {
          data: {
            intent: toPaymentIntentDto(resApprove.intent),
            approval: toApprovalDto(resApprove.approval),
          },
          replayed: resApprove.replayed,
        });
        return;
      }

      const rejectMatch = /^\/v1\/payment-intents\/([^/]+)\/reject$/.exec(pathname);
      if (method === 'POST' && rejectMatch?.[1]) {
        options.authService.assertHasRole(principal, 'payment:approve');
        const paymentIntentId = decodeURIComponent(rejectMatch[1]);
        const idempotencyKey = getRequiredIdempotencyKey(req);
        const rawBody = await readJsonBody(req);
        const body = ApiRejectPaymentIntentBodySchema.parse(rawBody);
        const tenantId = options.authService.assertTenantMatch(principal, body.tenantId);

        const updated = await options.paymentService.rejectPaymentIntent({
          tenantId,
          paymentIntentId,
          actorId: principal.actorId,
          reason: body.reason,
          expectedVersion: body.expectedVersion,
          idempotencyKey,
        });

        finalize(200, {
          data: {
            intent: toPaymentIntentDto(updated),
          },
        });
        return;
      }

      const submitMatch = /^\/v1\/payment-intents\/([^/]+)\/submit$/.exec(pathname);
      if (method === 'POST' && submitMatch?.[1]) {
        options.authService.assertHasRole(principal, 'payment:submit');
        const paymentIntentId = decodeURIComponent(submitMatch[1]);
        const idempotencyKey = getRequiredIdempotencyKey(req);
        const rawBody = await readJsonBody(req, { allowEmpty: true });
        const body = ApiSubmitPaymentIntentBodySchema.parse(rawBody);
        const tenantId = options.authService.assertTenantMatch(principal, body.tenantId);

        const queuedRes = await options.jobQueue.enqueueSubmission({
          tenantId,
          paymentIntentId,
          ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
          idempotencyKey,
          requestedBy: principal.actorId,
        });

        finalize(queuedRes.queued ? 202 : 200, {
          data: {
            intent: toPaymentIntentDto(queuedRes.intent),
            job: queuedRes.job,
            queued: queuedRes.queued,
          },
          replayed: queuedRes.replayed,
        });
        return;
      }

      const getIntentMatch = /^\/v1\/payment-intents\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && getIntentMatch?.[1]) {
        options.authService.assertHasRole(principal, 'payment:read');
        const paymentIntentId = decodeURIComponent(getIntentMatch[1]);
        const queryTenant = parsedUrl.searchParams.get('tenantId') ?? undefined;
        const tenantId = options.authService.assertTenantMatch(principal, queryTenant);

        const intent = await options.paymentService.getPaymentIntent(tenantId, paymentIntentId);
        const [approvals, signingRequests, broadcastAttempts, workerJobs, journalEntries] = await Promise.all([
          options.paymentService.listApprovals(tenantId, paymentIntentId),
          options.broadcaster.listSigningRequests(tenantId, paymentIntentId),
          options.broadcaster.listBroadcastAttempts(tenantId, paymentIntentId),
          options.jobQueue.listJobsForIntent(tenantId, paymentIntentId),
          options.ledgerService.listJournalEntriesForReference(tenantId, 'payment_intent', paymentIntentId),
        ]);

        finalize(200, {
          data: {
            intent: toPaymentIntentDto(intent),
            approvals: approvals.map(toApprovalDto),
            signingRequests: signingRequests.map(toSigningRequestDto),
            broadcastAttempts: broadcastAttempts.map(toBroadcastAttemptDto),
            workerJobs,
            journalEntries: journalEntries.map(toJournalEntryDto),
          },
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/balances') {
        options.authService.assertHasRole(principal, 'balance:read');
        const rawChainId = parsedUrl.searchParams.get('chainId');
        if (rawChainId !== null && !/^\d+$/.test(rawChainId)) {
          throw new ValidationError('Invalid chainId query parameter');
        }
        const parsedQuery = ApiBalancesQuerySchema.parse({
          tenantId: parsedUrl.searchParams.get('tenantId') ?? undefined,
          walletId: parsedUrl.searchParams.get('walletId') ?? undefined,
          chainId: rawChainId !== null ? Number(rawChainId) : undefined,
          tokenAddress: parsedUrl.searchParams.get('tokenAddress') ?? undefined,
        });
        const tenantId = options.authService.assertTenantMatch(principal, parsedQuery.tenantId);

        const balances = await options.ledgerService.listBalances({
          tenantId,
          ...(parsedQuery.walletId !== undefined ? { walletId: parsedQuery.walletId } : {}),
          ...(parsedQuery.chainId !== undefined ? { chainId: parsedQuery.chainId } : {}),
          ...(parsedQuery.tokenAddress !== undefined ? { tokenAddress: parsedQuery.tokenAddress } : {}),
        });

        finalize(200, {
          data: {
            balances: balances.map(toAccountBalanceDto),
          },
        });
        return;
      }

      finalize(404, {
        error: {
          code: 'NOT_FOUND',
          message: `Route not found: ${method} ${pathname}`,
          retryable: false,
          correlationId,
        },
      });
    } catch (err) {
      const mapped = mapErrorToHttp(err, correlationId);
      finalize(mapped.statusCode, mapped.body);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind API server port');
  }
  const actualHost = host === '0.0.0.0' ? '127.0.0.1' : host;

  return {
    server,
    host,
    port: addr.port,
    baseUrl: `http://${actualHost}:${addr.port}`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
