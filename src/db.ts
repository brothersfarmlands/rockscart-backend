import { Logger } from '@nestjs/common';
import { Pool, PoolClient, types, QueryResultRow } from 'pg';

// bigint (paise, stock units) and numeric columns are returned as numbers; values stay far below 2^53.
types.setTypeParser(20, (v) => Number(v));
types.setTypeParser(1700, (v) => Number(v));

export interface Queryable {
  query<T extends QueryResultRow = any>(text: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
}

export class Db implements Queryable {
  readonly pool: Pool;
  constructor(databaseUrl: string) {
    // Some poolers (Supabase, PgBouncer) refuse startup options: set DB_STARTUP_OPTIONS=off there; the release step
    // then stores search_path on the database logins instead (src/cli/release.ts).
    const options = process.env.DB_STARTUP_OPTIONS === 'off' ? undefined : '-c search_path=rockscart,public';
    this.pool = new Pool({ connectionString: databaseUrl, max: Number(process.env.DB_POOL_MAX ?? 10), options, connectionTimeoutMillis: 15_000 });
    // The database or its pooler may drop a waiting connection. The pool replaces it; without this listener the whole API would stop.
    this.pool.on('error', (e) => new Logger('Db').warn(`Idle database connection lost: ${e.message}`));
  }
  query<T extends QueryResultRow = any>(text: string, params?: unknown[]) {
    return this.pool.query<T>(text, params as any[]);
  }
  async one<T extends QueryResultRow = any>(text: string, params?: unknown[]): Promise<T | undefined> {
    return (await this.query<T>(text, params)).rows[0];
  }
  /** Runs fn in one transaction; any throw rolls everything back. */
  async tx<T>(fn: (c: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(new Tx(client));
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  close() {
    return this.pool.end();
  }
}

export class Tx implements Queryable {
  constructor(private readonly client: PoolClient) {}
  query<T extends QueryResultRow = any>(text: string, params?: unknown[]) {
    return this.client.query<T>(text, params as any[]);
  }
  async one<T extends QueryResultRow = any>(text: string, params?: unknown[]): Promise<T | undefined> {
    return (await this.query<T>(text, params)).rows[0];
  }
}

export const isUniqueViolation = (e: unknown) => typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
