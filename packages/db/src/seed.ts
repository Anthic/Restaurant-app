import { config } from 'dotenv';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { createDb } from './client';
import { branches, diningTables, menuCategories, menuItems, plans, stations, tenants } from './schema';

config({ path: resolve(__dirname, '../../../.env') });

/** Seed runs as the owner role (bypasses RLS), because it creates tenants. Local development only. */
async function main() {
  const url = process.env.DATABASE_MIGRATE_URL;
  if (!url) throw new Error('DATABASE_MIGRATE_URL is not set');
  const { db, pool } = createDb(url, { max: 1 });

  try {
    await db
      .insert(plans)
      .values([
        {
          code: 'free',
          name: 'Free',
          priceMinor: 0,
          limits: { branches: 1, stations: 2, staffSeats: 5 },
          features: ['qr_menu', 'live_orders'],
        },
        {
          code: 'pro',
          name: 'Pro',
          priceMinor: 4900,
          limits: { branches: 10, stations: 20, staffSeats: 100, models3d: 200 },
          features: ['qr_menu', 'live_orders', 'kds', 'ar_menu', 'ai_summary', 'csv_export', 'custom_domain'],
        },
      ])
      .onConflictDoNothing();

    const [pro] = await db.select().from(plans).where(eq(plans.code, 'pro'));
    if (!pro) throw new Error('plan missing');

    await db
      .insert(tenants)
      .values([
        { slug: 'demo', name: 'Demo Bistro', planId: pro.id, status: 'ACTIVE' },
        { slug: 'other', name: 'Other Cafe', planId: pro.id, status: 'ACTIVE' },
      ])
      .onConflictDoNothing();

    for (const slug of ['demo', 'other']) {
      const [t] = await db.select().from(tenants).where(eq(tenants.slug, slug));
      if (!t) continue;
      const existing = await db.select({ id: branches.id }).from(branches).where(eq(branches.tenantId, t.id));
      if (existing.length > 0) continue;

      const [branch] = await db.insert(branches).values({ tenantId: t.id, name: 'Main branch' }).returning();
      const [grill] = await db
        .insert(stations)
        .values({ tenantId: t.id, branchId: branch!.id, name: 'Grill' })
        .returning();
      const [cat] = await db.insert(menuCategories).values({ tenantId: t.id, name: 'Mains' }).returning();

      await db.insert(menuItems).values([
        {
          tenantId: t.id,
          categoryId: cat!.id,
          stationId: grill!.id,
          name: `${t.name} Burger`,
          priceMinor: 1200,
        },
        {
          tenantId: t.id,
          categoryId: cat!.id,
          stationId: grill!.id,
          name: `${t.name} Steak`,
          priceMinor: 2400,
        },
      ]);

      const tableRows = ['T1', 'T2', 'T3'].map((label) => ({
        tenantId: t.id,
        branchId: branch!.id,
        label,
        token: randomBytes(16).toString('base64url'), // 22 chars, unguessable
      }));
      await db.insert(diningTables).values(tableRows);
      console.log(`${slug}: table tokens`, tableRows.map((r) => `${r.label}=${r.token}`).join('  '));
    }
    console.log('seed done');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
