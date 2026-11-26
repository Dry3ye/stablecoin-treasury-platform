import { Pool, type PoolConfig } from 'pg';
import type { DatabaseClient, DatabaseTransaction, QueryResult } from './types.js';

export class PgDatabaseClient implements DatabaseClient {
  public readonly dialect = 'postgres' as const;
  private readonly pool: Pool;

  constructor(config: string | PoolConfig) {
    this.pool = typeof config === 'string' ? new Pool({ connectionString: config }) : new Pool(config);
    // Required by node-postgres so idle client disconnects (e.g. server restart/admin close)
    // do not raise uncaught EventEmitter errors; active queries still reject their own promises.
    this.pool.on('error', () => {});
  }

  public async exec(sql: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(sql);
    } finally {
      client.release();
    }
  }

  public async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    const res = await this.pool.query<T>(sql, [...params]);
    return {
      rows: res.rows,
      rowCount: res.rowCount ?? res.rows.length,
    };
  }

  public async transaction<T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const wrappedTx: DatabaseTransaction = {
        query: async <R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ) => {
          const res = await client.query<R>(sql, [...params]);
          return {
            rows: res.rows,
            rowCount: res.rowCount ?? res.rows.length,
          };
        },
      };
      const result = await fn(wrappedTx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve original error if rollback fails on a broken connection
      }
      throw err;
    } finally {
      client.release();
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
