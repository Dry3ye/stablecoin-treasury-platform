import { PGlite, type PGliteOptions } from '@electric-sql/pglite';
import type { DatabaseClient, DatabaseTransaction, QueryResult } from './types.js';

export class PgliteDatabaseClient implements DatabaseClient {
  public readonly dialect = 'pglite' as const;
  private readonly db: PGlite;

  constructor(dataDirOrOptions?: string | PGliteOptions) {
    this.db = typeof dataDirOrOptions === 'string' ? new PGlite(dataDirOrOptions) : new PGlite(dataDirOrOptions);
  }

  public static async create(dataDirOrOptions?: string | PGliteOptions): Promise<PgliteDatabaseClient> {
    const client = new PgliteDatabaseClient(dataDirOrOptions);
    await client.db.waitReady;
    return client;
  }

  public async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  public async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    const res = await this.db.query<T>(sql, [...params]);
    return {
      rows: res.rows,
      rowCount: res.rows.length > 0 ? res.rows.length : (res.affectedRows ?? 0),
    };
  }

  public async transaction<T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction(async (pgTx) => {
      const wrappedTx: DatabaseTransaction = {
        query: async <R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ) => {
          const res = await pgTx.query<R>(sql, [...params]);
          return {
            rows: res.rows,
            rowCount: res.rows.length > 0 ? res.rows.length : (res.affectedRows ?? 0),
          };
        },
      };
      return fn(wrappedTx);
    });
  }

  public async close(): Promise<void> {
    await this.db.close();
  }
}
