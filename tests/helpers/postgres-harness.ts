import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import EmbeddedPostgres from 'embedded-postgres';
import { PgDatabaseClient, runMigrations } from '@stp/treasury';

export interface IsolatedPostgresDatabase {
  readonly mode: 'external_postgres' | 'embedded_postgres';
  readonly databaseName: string;
  readonly connectionString: string;
  readonly db: PgDatabaseClient;
  /** Opens a completely independent TCP connection pool to the same PostgreSQL database. */
  openSeparateConnection(): PgDatabaseClient;
  close(): Promise<void>;
}

export interface RealPostgresCluster {
  readonly mode: 'external_postgres' | 'embedded_postgres';
  createIsolatedDatabase(options?: { migrate?: boolean }): Promise<IsolatedPostgresDatabase>;
  stop(): Promise<void>;
}

async function getFreeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral TCP port')));
        return;
      }
      const { port } = addr;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function buildConnectionStringForDb(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

function assertSafeDbName(dbName: string): string {
  if (!/^[a-z0-9_]+$/.test(dbName)) {
    throw new Error(`Unsafe PostgreSQL database name: ${dbName}`);
  }
  return dbName;
}

/**
 * Starts or connects to a real PostgreSQL 16 server:
 * - When DATABASE_URL is set (e.g., GitHub Actions postgres service), uses that server.
 * - Otherwise starts a local native PostgreSQL 16 daemon via embedded-postgres on an ephemeral port.
 */
export async function startRealPostgresCluster(): Promise<RealPostgresCluster> {
  const externalUrl = process.env.DATABASE_URL?.trim();
  const activeDbs: IsolatedPostgresDatabase[] = [];

  if (externalUrl) {
    const adminClient = new PgDatabaseClient(externalUrl);
    await adminClient.query('SELECT 1');

    return {
      mode: 'external_postgres',
      async createIsolatedDatabase(options = { migrate: true }) {
        const dbName = assertSafeDbName(`stp_${randomUUID().replace(/-/g, '').slice(0, 16)}`);
        await adminClient.query(`CREATE DATABASE ${dbName}`);
        const connStr = buildConnectionStringForDb(externalUrl, dbName);
        const primaryDb = new PgDatabaseClient(connStr);
        const extraClients: PgDatabaseClient[] = [];

        if (options.migrate !== false) {
          await runMigrations(primaryDb);
        }

        let closed = false;
        const iso: IsolatedPostgresDatabase = {
          mode: 'external_postgres',
          databaseName: dbName,
          connectionString: connStr,
          db: primaryDb,
          openSeparateConnection() {
            const client = new PgDatabaseClient(connStr);
            extraClients.push(client);
            return client;
          },
          async close() {
            if (closed) return;
            closed = true;
            while (extraClients.length > 0) {
              await extraClients.pop()!.close();
            }
            await primaryDb.close();
            await adminClient.query(`DROP DATABASE IF EXISTS ${dbName}`);
          },
        };
        activeDbs.push(iso);
        return iso;
      },
      async stop() {
        while (activeDbs.length > 0) {
          await activeDbs.pop()!.close();
        }
        await adminClient.close();
      },
    };
  }

  const port = await getFreeTcpPort();
  const password = `stp_${randomUUID().replace(/-/g, '')}`;
  const dataDir = join(tmpdir(), `stp-epg-${randomUUID().slice(0, 12)}`);
  const epg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password,
    port,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });

  await epg.initialise();
  await epg.start();

  const adminConnStr = `postgresql://postgres:${encodeURIComponent(password)}@127.0.0.1:${port}/postgres`;
  const adminClient = new PgDatabaseClient(adminConnStr);

  return {
    mode: 'embedded_postgres',
    async createIsolatedDatabase(options = { migrate: true }) {
      const dbName = assertSafeDbName(`stp_${randomUUID().replace(/-/g, '').slice(0, 16)}`);
      await epg.createDatabase(dbName);
      const connStr = `postgresql://postgres:${encodeURIComponent(password)}@127.0.0.1:${port}/${dbName}`;
      const primaryDb = new PgDatabaseClient(connStr);
      const extraClients: PgDatabaseClient[] = [];

      if (options.migrate !== false) {
        await runMigrations(primaryDb);
      }

      let closed = false;
      const iso: IsolatedPostgresDatabase = {
        mode: 'embedded_postgres',
        databaseName: dbName,
        connectionString: connStr,
        db: primaryDb,
        openSeparateConnection() {
          const client = new PgDatabaseClient(connStr);
          extraClients.push(client);
          return client;
        },
        async close() {
          if (closed) return;
          closed = true;
          while (extraClients.length > 0) {
            await extraClients.pop()!.close();
          }
          await primaryDb.close();
          await adminClient.query(`DROP DATABASE IF EXISTS ${dbName}`);
        },
      };
      activeDbs.push(iso);
      return iso;
    },
    async stop() {
      while (activeDbs.length > 0) {
        await activeDbs.pop()!.close();
      }
      await adminClient.close();
      await epg.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
