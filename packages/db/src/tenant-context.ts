import { sql } from 'drizzle-orm';
import type { Database } from './client';

/** The transaction handle drizzle gives you inside db.transaction(). Same query API as Database. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Run `fn` inside a transaction where every query is automatically limited to one tenant.
 *
 * How it works: set_config('app.tenant_id', <id>, true) is TRANSACTION-LOCAL, so it works with
 * PgBouncer in transaction mode and cannot leak to the next request on the same connection.
 * The RLS policies compare each row's tenant_id with that setting.
 *
 * The tenant id must come from the auth context (token, table token, sub-domain),
 * NEVER from the request body.
 */
export async function withTenant<T>(db: Database, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(tenantId)) {
    throw new Error('withTenant: tenantId must be a uuid');
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}
