import { config } from 'dotenv';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { appendEvent, createDb, events, menuItems, plans, tenants, withTenant, type DbHandle } from '../src';

config({ path: resolve(__dirname, '../../../.env') });

// Requires: docker compose up, db:migrate, db:seed. Runs as the APP role, the same as the API.
let h: DbHandle;
let demoId: string;
let otherId: string;

beforeAll(async () => {
  h = createDb(process.env.DATABASE_URL!, { max: 5 });
  const [d] = (await h.db.execute(sql`select tenant_id from app_resolve_tenant('demo')`)).rows as {
    tenant_id: string;
  }[];
  const [o] = (await h.db.execute(sql`select tenant_id from app_resolve_tenant('other')`)).rows as {
    tenant_id: string;
  }[];
  demoId = d!.tenant_id;
  otherId = o!.tenant_id;
});

afterAll(async () => {
  await h.pool.end();
});

describe('row-level security', () => {
  it('returns nothing when no tenant is set (fails closed)', async () => {
    const rows = await h.db.select().from(menuItems);
    expect(rows).toHaveLength(0);
  });

  it('shows a tenant only its own rows', async () => {
    const demo = await withTenant(h.db, demoId, (tx) => tx.select().from(menuItems));
    const other = await withTenant(h.db, otherId, (tx) => tx.select().from(menuItems));
    expect(demo.length).toBeGreaterThan(0);
    expect(other.length).toBeGreaterThan(0);
    expect(demo.every((r) => r.tenantId === demoId)).toBe(true);
    expect(other.every((r) => r.tenantId === otherId)).toBe(true);
  });

  it('hides another tenant even when the query asks for it by id', async () => {
    const [victim] = await withTenant(h.db, otherId, (tx) => tx.select().from(menuItems).limit(1));
    const leaked = await withTenant(h.db, demoId, (tx) =>
      tx.select().from(menuItems).where(eq(menuItems.id, victim!.id)),
    );
    expect(leaked).toHaveLength(0);
  });

  it('refuses to write a row for another tenant', async () => {
    const [mine] = await withTenant(h.db, demoId, (tx) => tx.select().from(menuItems).limit(1));
    await expect(
      withTenant(h.db, demoId, (tx) =>
        tx.insert(menuItems).values({
          tenantId: otherId, // forged
          categoryId: mine!.categoryId,
          name: 'evil',
          priceMinor: 1,
        }),
      ),
    ).rejects.toThrow();
  });

  it('cannot update or delete another tenant rows (0 rows touched)', async () => {
    const [victim] = await withTenant(h.db, otherId, (tx) => tx.select().from(menuItems).limit(1));
    const res = await withTenant(h.db, demoId, (tx) =>
      tx.update(menuItems).set({ priceMinor: 1 }).where(eq(menuItems.id, victim!.id)).returning(),
    );
    expect(res).toHaveLength(0);
  });

  it('does not let the app role change global plans', async () => {
    await expect(h.db.update(plans).set({ priceMinor: 0 })).rejects.toThrow();
  });

  it('shows a tenant only its own tenant row', async () => {
    const rows = await withTenant(h.db, demoId, (tx) => tx.select().from(tenants));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(demoId);
  });

  it('does not leak the tenant between requests on the same pool', async () => {
    await withTenant(h.db, demoId, (tx) => tx.select().from(menuItems));
    const after = await h.db.select().from(menuItems);
    expect(after).toHaveLength(0);
  });
});

describe('event outbox', () => {
  it('gives gapless unique sequence numbers under concurrency', async () => {
    const before = await withTenant(h.db, demoId, (tx) => tx.select({ n: tenants.eventSeq }).from(tenants));
    const start = before[0]!.n;

    const aggregate = crypto.randomUUID();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        withTenant(h.db, demoId, (tx) =>
          appendEvent(tx, { tenantId: demoId, type: 'test.event', aggregateId: aggregate, payload: { i } }),
        ),
      ),
    );

    const rows = await withTenant(h.db, demoId, (tx) =>
      tx.select({ seq: events.seq }).from(events).where(eq(events.aggregateId, aggregate)),
    );
    const seqs = rows.map((r) => r.seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => start + 1 + i));
  });
});
