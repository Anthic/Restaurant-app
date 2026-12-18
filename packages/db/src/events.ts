import { eq, sql } from 'drizzle-orm';
import { events, tenants } from './schema';
import type { Tx } from './tenant-context';

/**
 * Append a domain event inside the caller's transaction (transactional outbox).
 *
 * The `UPDATE tenants SET event_seq = event_seq + 1 ... RETURNING` takes a row lock on the tenant,
 * so two concurrent orders in the same restaurant get seq N and N+1 with no gaps or duplicates.
 * Cost: writes inside one restaurant are briefly serialized on that row. That is fine for
 * restaurant volumes (tens of events per second per tenant, at most).
 *
 * Must be called from inside withTenant(); RLS only lets us update the current tenant's row.
 */
export async function appendEvent(
  tx: Tx,
  input: { tenantId: string; type: string; aggregateId: string; payload: Record<string, unknown> },
): Promise<number> {
  const [row] = await tx
    .update(tenants)
    .set({ eventSeq: sql`${tenants.eventSeq} + 1` })
    .where(eq(tenants.id, input.tenantId))
    .returning({ seq: tenants.eventSeq });

  if (!row) throw new Error('appendEvent: tenant not visible (wrong tenant context?)');

  await tx.insert(events).values({
    tenantId: input.tenantId,
    seq: row.seq,
    type: input.type,
    aggregateId: input.aggregateId,
    payload: input.payload,
  });

  return row.seq;
}
