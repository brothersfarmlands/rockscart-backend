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
    this.pool = new Pool({ connectionString: databaseUrl, max: 10, options: '-c search_path=rockscart,public' });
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
