import { parseBaseUnits } from '@stp/contracts';

export interface QueryResult<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: T[];
  readonly rowCount: number;
}

export interface QueryExecutor {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>>;
}

export interface DatabaseTransaction extends QueryExecutor {}

export interface DatabaseClient extends QueryExecutor {
  readonly dialect: 'pglite' | 'postgres';
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function rowBigInt(value: unknown, field: string): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Unsafe integer in DB column ${field}: ${String(value)}`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    if (/^-?(0|[1-9][0-9]*)$/.test(value)) {
      return BigInt(value);
    }
    return parseBaseUnits(value);
  }
  throw new Error(`Cannot parse bigint from DB column ${field}: ${String(value)}`);
}

export function rowInt(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value === 'bigint' && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value);
  }
  if (typeof value === 'string' && /^-?(0|[1-9][0-9]*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  throw new Error(`Cannot parse safe integer from DB column ${field}: ${String(value)}`);
}

export function rowIsoTimestamp(value: unknown, field: string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return new Date(value).toISOString();
  }
  throw new Error(`Cannot parse timestamp from DB column ${field}: ${String(value)}`);
}
