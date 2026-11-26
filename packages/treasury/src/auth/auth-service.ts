import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  ApiRoleSchema,
  ForbiddenError,
  IssueApiKeyInputSchema,
  UnauthorizedError,
  type ActorType,
  type ApiKeyRecord,
  type ApiRole,
  type AuthPrincipal,
  type IssueApiKeyInput,
} from '@stp/contracts';
import { z } from 'zod';
import { rowIsoTimestamp, type DatabaseClient } from '../db/types.js';

interface ApiKeyRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  actor_id: string;
  actor_type: ActorType;
  roles: unknown;
  label: string;
  token_hash: string;
  revoked_at: unknown;
  expires_at: unknown;
  created_at: unknown;
}

const RolesArraySchema = z.array(ApiRoleSchema);

function hashBearerToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function parseRoles(raw: unknown): ApiRole[] {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return RolesArraySchema.parse(parsed);
}

function mapApiKeyRow(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    actorId: row.actor_id,
    actorType: row.actor_type,
    roles: parseRoles(row.roles),
    label: row.label,
    revokedAt: row.revoked_at !== null ? rowIsoTimestamp(row.revoked_at, 'revoked_at') : null,
    expiresAt: row.expires_at !== null ? rowIsoTimestamp(row.expires_at, 'expires_at') : null,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
  };
}

export class AuthService {
  constructor(
    private readonly db: DatabaseClient,
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  /**
   * Issues a tenant-scoped bearer token. Only the SHA-256 hash is persisted in PostgreSQL;
   * the raw token is returned once to the caller and never stored in plaintext.
   */
  public async issueApiKey(rawInput: IssueApiKeyInput): Promise<{
    apiKey: ApiKeyRecord;
    token: string;
  }> {
    const parsed = IssueApiKeyInputSchema.parse(rawInput);
    const distinctRoles = Array.from(new Set(parsed.roles));
    const keyId = parsed.id ?? `key_${randomUUID()}`;
    const rawToken = `stp_live_local_${randomBytes(24).toString('base64url')}`;
    const tokenHash = hashBearerToken(rawToken);
    const expiresAtIso = parsed.expiresAt ? new Date(parsed.expiresAt).toISOString() : null;

    const res = await this.db.query<ApiKeyRow>(
      `INSERT INTO api_keys (
        id, tenant_id, actor_id, actor_type, roles, label, token_hash, expires_at
      ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
      RETURNING *`,
      [
        keyId,
        parsed.tenantId,
        parsed.actorId,
        parsed.actorType,
        JSON.stringify(distinctRoles),
        parsed.label,
        tokenHash,
        expiresAtIso,
      ],
    );

    if (!res.rows[0]) {
      throw new Error('Failed to persist API key');
    }

    return {
      apiKey: mapApiKeyRow(res.rows[0]),
      token: rawToken,
    };
  }

  public async revokeApiKey(tenantId: string, keyId: string): Promise<void> {
    await this.db.query(
      `UPDATE api_keys SET revoked_at = NOW() WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL`,
      [tenantId, keyId],
    );
  }

  public async authenticateBearerHeader(authorizationHeader: string | undefined): Promise<AuthPrincipal> {
    if (!authorizationHeader) {
      throw new UnauthorizedError('Missing Authorization header');
    }
    const match = /^Bearer\s+([^\s]+)$/i.exec(authorizationHeader.trim());
    if (!match?.[1]) {
      throw new UnauthorizedError('Invalid Authorization header format; expected Bearer token');
    }

    const tokenHash = hashBearerToken(match[1]);
    const res = await this.db.query<ApiKeyRow>(
      `SELECT * FROM api_keys WHERE token_hash = $1`,
      [tokenHash],
    );
    const row = res.rows[0];
    if (!row) {
      throw new UnauthorizedError('Invalid API token');
    }

    const record = mapApiKeyRow(row);
    if (record.revokedAt !== null) {
      throw new UnauthorizedError('API token has been revoked');
    }
    if (record.expiresAt !== null && this.nowFn().getTime() >= new Date(record.expiresAt).getTime()) {
      throw new UnauthorizedError('API token has expired');
    }

    return {
      keyId: record.id,
      tenantId: record.tenantId,
      actorId: record.actorId,
      actorType: record.actorType,
      roles: record.roles,
    };
  }

  public assertHasRole(principal: AuthPrincipal, requiredRole: ApiRole): void {
    if (!principal.roles.includes(requiredRole)) {
      throw new ForbiddenError(
        `Actor '${principal.actorId}' lacks required role '${requiredRole}'`,
        { requiredRole, actorType: principal.actorType },
      );
    }
  }

  public assertTenantMatch(principal: AuthPrincipal, requestedTenantId: string | undefined): string {
    if (requestedTenantId !== undefined && requestedTenantId !== principal.tenantId) {
      throw new ForbiddenError('Token tenant scope does not match requested tenantId', {
        tokenTenantId: principal.tenantId,
        requestedTenantId,
      });
    }
    return principal.tenantId;
  }
}
