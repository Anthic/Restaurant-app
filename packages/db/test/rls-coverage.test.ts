import { config } from 'dotenv';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDb, type DbHandle } from '../src';

config({ path: resolve(__dirname, '../../../.env') });

/**
 * Safety net for the most expensive mistake in a multi-tenant system: adding a table with a
 * tenant_id column and forgetting its RLS policy. This test looks at the REAL database, so it
 * fails the moment any such table is missing row-level security, whoever forgot it.
 */
let h: DbHandle;

beforeAll(() => {
  h = createDb(process.env.DATABASE_URL!, { max: 2 });
});
afterAll(async () => {
  await h.pool.end();
});

interface Row extends Record<string, unknown> {
  table_name: string;
  rls: boolean;
  policies: number;
}

describe('RLS coverage', () => {
  it('every table with a tenant_id column has RLS enabled and at least one policy', async () => {
    const res = await h.db.execute(sql`
      select c.table_name,
             t.rowsecurity as rls,
             (select count(*)::int from pg_policies p
               where p.schemaname = 'public' and p.tablename = c.table_name) as policies
      from information_schema.columns c
      join pg_tables t on t.schemaname = 'public' and t.tablename = c.table_name
      where c.table_schema = 'public' and c.column_name = 'tenant_id'
      order by c.table_name`);
    const rows = res.rows as Row[];

    // Guard against the query silently matching nothing (which would make this test pass for the wrong reason).
    expect(rows.length).toBeGreaterThanOrEqual(10);
    expect(rows.map((r) => r.table_name)).toEqual(
      expect.arrayContaining(['staff', 'orders', 'refresh_tokens', 'recovery_codes']),
    );

    const unprotected = rows.filter((r) => !r.rls || r.policies < 1).map((r) => r.table_name);
    expect(unprotected, `tables without RLS: ${unprotected.join(', ')}`).toEqual([]);
  });

  it('the app role is not a superuser and cannot bypass RLS', async () => {
    const res = await h.db.execute(
      sql`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`,
    );
    expect(res.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });
});
