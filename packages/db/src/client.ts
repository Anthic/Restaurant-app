import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

export type Schema = typeof schema;
export type Database = NodePgDatabase<Schema>;

export interface DbHandle {
  pool: Pool;
  db: Database;
}

/**
 * Create a pool + drizzle instance.
 * The API must pass DATABASE_URL (role ros_app, subject to RLS).
 * Only migrations / seed / tests-as-admin should ever pass the owner URL.
 */
export function createDb(connectionString: string, opts: { max?: number } = {}): DbHandle {
  const pool = new Pool({
    connectionString,
    max: opts.max ?? 10,
    // A runaway query must not hold a connection forever.
    statement_timeout: 10_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
    idle_in_transaction_session_timeout: 15_000,
  });
  const db = drizzle(pool, { schema });
  return { pool, db };
}
