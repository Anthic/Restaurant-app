// Creates (or resets the password of) the OWNER of one restaurant. Run it yourself, locally:
//   OWNER_EMAIL=you@example.com OWNER_PASSWORD='a-long-password' pnpm --filter @ros/api create-owner
// Optional: OWNER_TENANT (default "demo"), OWNER_NAME (default "Owner").
// The password is read from the environment, never from code. It runs as the admin DB role (bypasses RLS).
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });
const argon2 = require('argon2');
const { and, eq } = require('drizzle-orm');
const { createDb, tenants, staff } = require('@ros/db');

async function main() {
  const url = process.env.DATABASE_MIGRATE_URL;
  const email = (process.env.OWNER_EMAIL || '').trim().toLowerCase();
  const password = process.env.OWNER_PASSWORD || '';
  const slug = process.env.OWNER_TENANT || 'demo';
  const name = process.env.OWNER_NAME || 'Owner';
  if (!url) throw new Error('DATABASE_MIGRATE_URL is not set (check .env)');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('OWNER_EMAIL is missing or not an email');
  if (password.length < 10) throw new Error('OWNER_PASSWORD must be at least 10 characters');

  const { db, pool } = createDb(url, { max: 1 });
  try {
    const [t] = await db.select().from(tenants).where(eq(tenants.slug, slug));
    if (!t) throw new Error(`Restaurant "${slug}" not found. Run: pnpm db:seed`);
    const passwordHash = await argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });

    const [existing] = await db
      .select()
      .from(staff)
      .where(and(eq(staff.tenantId, t.id), eq(staff.email, email)));
    if (existing) {
      if (existing.role !== 'OWNER') throw new Error('That email is already a non-owner staff member here');
      await db
        .update(staff)
        .set({ passwordHash, isActive: true, failedLoginCount: 0, lockedUntil: null })
        .where(eq(staff.id, existing.id));
      console.log(`Owner password reset for ${email} @ ${slug}`);
    } else {
      await db.insert(staff).values({ tenantId: t.id, email, name, role: 'OWNER', passwordHash });
      console.log(`Owner created: ${email} @ ${slug}`);
    }
  } finally {
    await pool.end();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
