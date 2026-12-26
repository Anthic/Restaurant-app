import { config } from 'dotenv';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import * as argon2 from 'argon2';
import { and, eq, inArray } from 'drizzle-orm';
import { authenticator } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  auditLogs,
  createDb,
  plans,
  recoveryCodes,
  refreshTokens,
  sql,
  staff,
  tenants,
  withTenant,
  type DbHandle,
} from '@ros/db';
import { loadEnv } from '../src/config/env';

/**
 * Staff management + audit log, end to end: the real app against a real Postgres as the restricted ros_app
 * role. Same setup as auth.integration.test.ts (needs docker compose up + db:migrate + `nest build`).
 * It makes its own two restaurants and deletes them afterwards.
 */
config({ path: resolve(__dirname, '../../../.env') });
process.env.RATE_LIMIT_MAX = '100000';
process.env.LOGIN_FAIL_MAX = '100000';
process.env.REDIS_URL = '';
process.env.JWT_ACCESS_SECRET ??= randomBytes(32).toString('base64');
process.env.AUTH_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const PASSWORD = 'Correct-Horse-9';
const run = randomBytes(3).toString('hex');
const slugA = `st-a-${run}`;
const slugB = `st-b-${run}`;

let app: NestFastifyApplication;
let admin: DbHandle;
let appDb: DbHandle;
let tenantA: string;
let tenantB: string;
let hash: string;
let ownerA: { id: string; email: string; token: string };
let ownerB: { id: string; email: string; token: string };
const tenantIds: string[] = [];

type Role = 'OWNER' | 'MANAGER' | 'KITCHEN' | 'WAITER';
let n = 0;
async function mkStaff(tenantId: string, role: Role, label = role.toLowerCase()) {
  const email = `${label}${++n}-${run}@it.test`;
  const [row] = await admin.db
    .insert(staff)
    .values({ tenantId, email, name: `${label} ${n}`, role, passwordHash: hash })
    .returning();
  return { id: row!.id, email };
}

const call = (
  slug: string,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  o: { token?: string; body?: object; cookie?: string } = {},
) =>
  app.inject({
    method,
    url,
    headers: { 'x-tenant-slug': slug, ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
    ...(o.body ? { payload: o.body } : {}),
    ...(o.cookie ? { cookies: { ros_rt: o.cookie } } : {}),
  });
const login = (slug: string, email: string, password = PASSWORD) =>
  call(slug, 'POST', '/auth/login', { body: { email, password } });
const cookieOf = (r: { cookies: Array<{ name: string; value: string }> }) =>
  r.cookies.find((c) => c.name === 'ros_rt')?.value;

async function signIn(slug: string, email: string, password = PASSWORD) {
  const r = await login(slug, email, password);
  expect(r.statusCode).toBe(200);
  return { token: r.json().accessToken as string, cookie: cookieOf(r)! };
}
/** A staff member created by the owner through the API, so tests start from the real flow. */
async function createViaApi(role: 'MANAGER' | 'KITCHEN' | 'WAITER', password = 'Chosen-Pass-123') {
  const email = `api${++n}-${run}@it.test`;
  const res = await call(slugA, 'POST', '/staff', {
    token: ownerA.token,
    body: { name: `Api ${n}`, email, role, password },
  });
  expect(res.statusCode).toBe(201);
  return { id: res.json().staff.id as string, email, password };
}
const auditCount = async (tenantId: string, action?: string) => {
  const rows = await admin.db
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(
      action
        ? and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, action))
        : eq(auditLogs.tenantId, tenantId),
    );
  return rows.length;
};
/** Postgres error code behind a drizzle error. */
async function pgCode(p: Promise<unknown>) {
  try {
    await p;
    return null;
  } catch (e) {
    let cur: unknown = e;
    for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
      const c = (cur as { code?: string }).code;
      if (typeof c === 'string') return c;
      cur = (cur as { cause?: unknown }).cause;
    }
    return 'unknown';
  }
}
/** A valid TOTP code for the NEXT 30-second window (the current step was already used by enable). */
const nextCode = (secret: string) => authenticator.clone({ epoch: Date.now() + 30_000 }).generate(secret);

beforeAll(async () => {
  admin = createDb(process.env.DATABASE_MIGRATE_URL!, { max: 2 });
  appDb = createDb(process.env.DATABASE_URL!, { max: 2 });
  hash = await argon2.hash(PASSWORD, {
    type: argon2.argon2id,
    memoryCost: 1024,
    timeCost: 1,
    parallelism: 1,
  });

  await admin.db.insert(plans).values({ code: 'it-plan', name: 'IT', priceMinor: 0 }).onConflictDoNothing();
  const [plan] = await admin.db.select().from(plans).where(eq(plans.code, 'it-plan'));
  const made = await admin.db
    .insert(tenants)
    .values([
      { slug: slugA, name: 'ST A', planId: plan!.id, status: 'ACTIVE' },
      { slug: slugB, name: 'ST B', planId: plan!.id, status: 'ACTIVE' },
    ])
    .returning();
  tenantA = made.find((t) => t.slug === slugA)!.id;
  tenantB = made.find((t) => t.slug === slugB)!.id;
  tenantIds.push(tenantA, tenantB);

  const { createApp } = (await import(
    resolve(__dirname, '../dist/app.setup')
  )) as typeof import('../src/app.setup');
  app = await createApp(loadEnv());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  const a = await mkStaff(tenantA, 'OWNER');
  const b = await mkStaff(tenantB, 'OWNER');
  ownerA = { ...a, token: (await signIn(slugA, a.email)).token };
  ownerB = { ...b, token: (await signIn(slugB, b.email)).token };
});

afterAll(async () => {
  await app?.close();
  if (tenantIds.length) {
    await admin.db.delete(refreshTokens).where(inArray(refreshTokens.tenantId, tenantIds));
    await admin.db.delete(recoveryCodes).where(inArray(recoveryCodes.tenantId, tenantIds));
    await admin.db.delete(staff).where(inArray(staff.tenantId, tenantIds));
    await admin.db.delete(tenants).where(inArray(tenants.id, tenantIds)); // audit_logs go with the tenant
  }
  await admin?.pool.end();
  await appDb?.pool.end();
});

describe('who may manage staff', () => {
  const someId = '00000000-0000-4000-8000-000000000000';
  const routes = [
    ['GET', '/staff', undefined],
    ['POST', '/staff', { name: 'X', email: 'x@it.test', role: 'WAITER' }],
    ['PATCH', `/staff/${someId}`, { isActive: false }],
    ['POST', `/staff/${someId}/password`, {}],
    ['GET', '/audit-logs', undefined],
    ['POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'Another-Pass-123' }],
  ] as const;

  it.each(['MANAGER', 'KITCHEN', 'WAITER'] as const)('a %s gets 403 on every one of them', async (role) => {
    const u = await mkStaff(tenantA, role);
    const { token } = await signIn(slugA, u.email);
    for (const [method, url, body] of routes) {
      const r = await call(slugA, method, url, { token, ...(body ? { body } : {}) });
      expect(r.statusCode, `${method} ${url}`).toBe(403);
      expect(r.json().error.code).toBe('AUTH_FORBIDDEN');
    }
  });

  it('nobody signed in gets 401', async () => {
    for (const [method, url, body] of routes) {
      const r = await call(slugA, method, url, body ? { body } : {});
      expect(r.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});

describe('creating staff', () => {
  it('uses the password the owner chose, never echoes it, and stores only an argon2 hash', async () => {
    const email = `chosen-${run}@it.test`;
    const res = await call(slugA, 'POST', '/staff', {
      token: ownerA.token,
      body: { name: 'Chosen', email, role: 'WAITER', password: 'Chosen-Pass-123' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.staff).toMatchObject({ email, role: 'WAITER', isActive: true, totpEnabled: false });
    expect(body.temporaryPassword).toBeUndefined();
    expect(res.payload).not.toContain('Chosen-Pass-123');
    expect(res.payload).not.toMatch(/hash|secret/i);
    expect(res.headers['cache-control']).toBe('no-store');

    const [row] = await admin.db.select().from(staff).where(eq(staff.id, body.staff.id));
    expect(row!.passwordHash).toMatch(/^\$argon2id\$/);
    expect(row!.passwordHash).not.toContain('Chosen-Pass-123');

    const session = await login(slugA, email, 'Chosen-Pass-123');
    expect(session.statusCode).toBe(200);
    expect(session.json().user.role).toBe('WAITER');
  });

  it('makes a strong password and shows it exactly once when none is given', async () => {
    const email = `gen-${run}@it.test`;
    const res = await call(slugA, 'POST', '/staff', {
      token: ownerA.token,
      body: { name: 'Generated', email, role: 'KITCHEN' },
    });
    expect(res.statusCode).toBe(201);
    const temp = res.json().temporaryPassword as string;
    expect(temp).toHaveLength(16);
    expect((await login(slugA, email, temp)).statusCode).toBe(200);

    const list = await call(slugA, 'GET', '/staff', { token: ownerA.token });
    expect(list.payload).not.toContain(temp); // it is not recoverable afterwards
  });

  it('refuses an owner role, a short password, a bad email and an empty name', async () => {
    const bad = (body: object) => call(slugA, 'POST', '/staff', { token: ownerA.token, body });
    const ok = { name: 'Valid', email: `valid-${run}@it.test`, role: 'WAITER' };
    for (const body of [
      { ...ok, role: 'OWNER' },
      { ...ok, role: 'ADMIN' },
      { ...ok, password: 'short' },
      { ...ok, email: 'not-an-email' },
      { ...ok, name: '   ' },
    ]) {
      const r = await bad(body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
      expect(r.json().error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('ignores fields the client has no business setting (tenant, active, hash, 2FA)', async () => {
    const email = `mass-${run}@it.test`;
    const res = await call(slugA, 'POST', '/staff', {
      token: ownerA.token,
      body: {
        name: 'Mass',
        email,
        role: 'KITCHEN',
        password: 'Chosen-Pass-123',
        tenantId: tenantB,
        isActive: false,
        passwordHash: 'x',
        totpEnabled: true,
      },
    });
    expect(res.statusCode).toBe(201);
    const [row] = await admin.db.select().from(staff).where(eq(staff.id, res.json().staff.id));
    expect(row).toMatchObject({ tenantId: tenantA, isActive: true, totpEnabled: false });
    expect(row!.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it('refuses a duplicate email (and logs nothing for it), but another restaurant may reuse it', async () => {
    const email = `dup-${run}@it.test`;
    const body = { name: 'Dup', email, role: 'WAITER', password: 'Chosen-Pass-123' };
    expect((await call(slugA, 'POST', '/staff', { token: ownerA.token, body })).statusCode).toBe(201);

    const before = await auditCount(tenantA, 'staff.create');
    const again = await call(slugA, 'POST', '/staff', { token: ownerA.token, body });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('STAFF_EMAIL_TAKEN');
    expect(await auditCount(tenantA, 'staff.create')).toBe(before); // rolled back together

    expect((await call(slugB, 'POST', '/staff', { token: ownerB.token, body })).statusCode).toBe(201);
  });
});

describe('restaurants are separate', () => {
  it('owner A cannot list, edit, deactivate or reset a staff member of restaurant B', async () => {
    const victim = await mkStaff(tenantB, 'WAITER', 'victim');
    const list = await call(slugA, 'GET', '/staff', { token: ownerA.token });
    expect(list.statusCode).toBe(200);
    expect(list.payload).not.toContain(victim.id);

    const edit = await call(slugA, 'PATCH', `/staff/${victim.id}`, {
      token: ownerA.token,
      body: { isActive: false },
    });
    expect(edit.statusCode).toBe(404);
    expect(edit.json().error.code).toBe('STAFF_NOT_FOUND');
    const reset = await call(slugA, 'POST', `/staff/${victim.id}/password`, {
      token: ownerA.token,
      body: { password: 'Hacked-Pass-123' },
    });
    expect(reset.statusCode).toBe(404);

    // Untouched: still active, old password still works.
    expect((await login(slugB, victim.email)).statusCode).toBe(200);
    // And A's token is useless on B's address.
    expect((await call(slugB, 'GET', '/staff', { token: ownerA.token })).statusCode).toBe(401);
  });

  it('owner B sees only their own staff', async () => {
    const list = (await call(slugB, 'GET', '/staff', { token: ownerB.token })).json() as Array<{
      id: string;
    }>;
    expect(list.length).toBeGreaterThan(0);
    const ids = list.map((s) => s.id);
    const rows = await admin.db.select().from(staff).where(inArray(staff.id, ids));
    expect(rows.every((r) => r.tenantId === tenantB)).toBe(true);
  });
});

describe('editing staff', () => {
  it('owner accounts cannot be changed or reset here, not even their own', async () => {
    const edit = await call(slugA, 'PATCH', `/staff/${ownerA.id}`, {
      token: ownerA.token,
      body: { isActive: false },
    });
    expect(edit.statusCode).toBe(403);
    expect(edit.json().error.code).toBe('STAFF_OWNER_PROTECTED');
    const reset = await call(slugA, 'POST', `/staff/${ownerA.id}/password`, {
      token: ownerA.token,
      body: {},
    });
    expect(reset.statusCode).toBe(403);
    expect((await call(slugA, 'GET', '/staff', { token: ownerA.token })).statusCode).toBe(200); // still active
  });

  it('nobody can be promoted to owner', async () => {
    const m = await createViaApi('MANAGER');
    const r = await call(slugA, 'PATCH', `/staff/${m.id}`, { token: ownerA.token, body: { role: 'OWNER' } });
    expect(r.statusCode).toBe(400);
  });

  it('a role change counts immediately, even for a token issued before it', async () => {
    const m = await createViaApi('WAITER');
    const { token } = await signIn(slugA, m.email, m.password);
    expect((await call(slugA, 'GET', '/auth/me', { token })).json().role).toBe('WAITER');

    const r = await call(slugA, 'PATCH', `/staff/${m.id}`, {
      token: ownerA.token,
      body: { role: 'MANAGER', name: 'Renamed' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ role: 'MANAGER', name: 'Renamed' });
    expect((await call(slugA, 'GET', '/auth/me', { token })).json().role).toBe('MANAGER');
  });

  it('deactivating signs them out at once, kills their refresh token, and blocks login; reactivating restores it', async () => {
    const m = await createViaApi('MANAGER');
    const { token, cookie } = await signIn(slugA, m.email, m.password);

    const off = await call(slugA, 'PATCH', `/staff/${m.id}`, {
      token: ownerA.token,
      body: { isActive: false },
    });
    expect(off.statusCode).toBe(200);
    expect(off.json().isActive).toBe(false);

    expect((await call(slugA, 'GET', '/auth/me', { token })).statusCode).toBe(401); // same access token, dead now
    expect((await call(slugA, 'POST', '/auth/refresh', { cookie })).statusCode).toBe(401);
    expect((await login(slugA, m.email, m.password)).statusCode).toBe(401);

    await call(slugA, 'PATCH', `/staff/${m.id}`, { token: ownerA.token, body: { isActive: true } });
    expect((await login(slugA, m.email, m.password)).statusCode).toBe(200);
  });

  it('a session from before a deactivation stays dead even after they are switched back on', async () => {
    const m = await createViaApi('MANAGER');
    const { cookie } = await signIn(slugA, m.email, m.password);
    await call(slugA, 'PATCH', `/staff/${m.id}`, { token: ownerA.token, body: { isActive: false } });
    await call(slugA, 'PATCH', `/staff/${m.id}`, { token: ownerA.token, body: { isActive: true } });
    // Not used while they were off, so ONLY the revoke at deactivation can be what refuses it now.
    expect((await call(slugA, 'POST', '/auth/refresh', { cookie })).statusCode).toBe(401);
  });

  it('an edit that changes nothing writes nothing and logs nothing', async () => {
    const m = await createViaApi('KITCHEN');
    const before = await auditCount(tenantA);
    const r = await call(slugA, 'PATCH', `/staff/${m.id}`, {
      token: ownerA.token,
      body: { role: 'KITCHEN' },
    });
    expect(r.statusCode).toBe(200);
    expect(await auditCount(tenantA)).toBe(before);
  });

  it('rejects an empty edit and a malformed id', async () => {
    const m = await createViaApi('KITCHEN');
    for (const body of [{}, { nonsense: 1 }]) {
      expect((await call(slugA, 'PATCH', `/staff/${m.id}`, { token: ownerA.token, body })).statusCode).toBe(
        400,
      );
    }
    expect(
      (await call(slugA, 'PATCH', '/staff/not-a-uuid', { token: ownerA.token, body: { isActive: false } }))
        .statusCode,
    ).toBe(400);
  });
});

describe('passwords', () => {
  it('owner reset: the old password dies, the new one works, old sessions end, a lockout is cleared', async () => {
    const m = await createViaApi('MANAGER');
    const { cookie } = await signIn(slugA, m.email, m.password);
    for (let i = 0; i < 5; i++) await login(slugA, m.email, 'wrong-wrong-1'); // now locked
    expect((await login(slugA, m.email, m.password)).statusCode).toBe(401);

    const r = await call(slugA, 'POST', `/staff/${m.id}/password`, {
      token: ownerA.token,
      body: { password: 'Brand-New-Pass-1' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().temporaryPassword).toBeUndefined();

    expect((await call(slugA, 'POST', '/auth/refresh', { cookie })).statusCode).toBe(401);
    expect((await login(slugA, m.email, m.password)).statusCode).toBe(401);
    expect((await login(slugA, m.email, 'Brand-New-Pass-1')).statusCode).toBe(200);
  });

  it('owner reset with no password in the body makes one and shows it once', async () => {
    const m = await createViaApi('WAITER');
    const r = await call(slugA, 'POST', `/staff/${m.id}/password`, { token: ownerA.token, body: {} });
    expect(r.statusCode).toBe(200);
    const temp = r.json().temporaryPassword as string;
    expect(temp).toHaveLength(16);
    expect((await login(slugA, m.email, temp)).statusCode).toBe(200);
  });

  it('rejects a short password on reset', async () => {
    const m = await createViaApi('WAITER');
    const r = await call(slugA, 'POST', `/staff/${m.id}/password`, {
      token: ownerA.token,
      body: { password: 'short' },
    });
    expect(r.statusCode).toBe(400);
  });

  it('the owner changes their own password; it needs the current one, and a wrong one counts as a failed login', async () => {
    const o = await mkStaff(tenantA, 'OWNER', 'selfpw');
    const { token, cookie } = await signIn(slugA, o.email);
    const change = (body: object) => call(slugA, 'POST', '/auth/password', { token, body });

    const wrong = await change({ currentPassword: 'not-my-password', newPassword: 'Another-Pass-123' });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('AUTH_INVALID_CREDENTIALS');
    const [row] = await admin.db.select().from(staff).where(eq(staff.id, o.id));
    expect(row!.failedLoginCount).toBe(1);

    expect((await change({ currentPassword: PASSWORD, newPassword: PASSWORD })).statusCode).toBe(400);
    expect((await change({ currentPassword: PASSWORD, newPassword: 'short' })).statusCode).toBe(400);

    expect((await change({ currentPassword: PASSWORD, newPassword: 'Another-Pass-123' })).statusCode).toBe(
      204,
    );
    expect((await call(slugA, 'POST', '/auth/refresh', { cookie })).statusCode).toBe(401); // signed out everywhere
    expect((await login(slugA, o.email, PASSWORD)).statusCode).toBe(401);
    expect((await login(slugA, o.email, 'Another-Pass-123')).statusCode).toBe(200);

    const logged = await admin.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.targetId, o.id), eq(auditLogs.action, 'auth.password_changed')));
    expect(logged).toHaveLength(1);
    expect(logged[0]!.actorId).toBe(o.id);
  });

  it('with 2FA on, the owner also needs a valid code to change the password', async () => {
    const o = await mkStaff(tenantA, 'OWNER', 'selfpw2fa');
    const { token } = await signIn(slugA, o.email);
    const secret = (await call(slugA, 'POST', '/auth/2fa/setup', { token })).json().manualKey as string;
    const on = await call(slugA, 'POST', '/auth/2fa/enable', {
      token,
      body: { code: authenticator.generate(secret) },
    });
    expect(on.statusCode).toBe(200);

    const change = (body: object) => call(slugA, 'POST', '/auth/password', { token, body });
    const noCode = await change({ currentPassword: PASSWORD, newPassword: 'Another-Pass-123' });
    expect(noCode.statusCode).toBe(401);
    const badCode = await change({
      currentPassword: PASSWORD,
      newPassword: 'Another-Pass-123',
      code: '000000',
    });
    expect(badCode.statusCode).toBe(401);
    const ok = await change({
      currentPassword: PASSWORD,
      newPassword: 'Another-Pass-123',
      code: nextCode(secret),
    });
    expect(ok.statusCode).toBe(204);
  });
});

describe('audit log', () => {
  it('records who did what, newest first, with the actor, and never a secret', async () => {
    const created = await call(slugA, 'POST', '/staff', {
      token: ownerA.token,
      body: { name: 'Trail', email: `trail-${run}@it.test`, role: 'WAITER' },
    });
    const temp = created.json().temporaryPassword as string;
    const id = created.json().staff.id as string;
    const reset = await call(slugA, 'POST', `/staff/${id}/password`, { token: ownerA.token, body: {} });
    const resetTemp = reset.json().temporaryPassword as string;
    await call(slugA, 'PATCH', `/staff/${id}`, { token: ownerA.token, body: { role: 'KITCHEN' } });
    await call(slugA, 'PATCH', `/staff/${id}`, { token: ownerA.token, body: { isActive: false } });

    const res = await call(slugA, 'GET', '/audit-logs?limit=100', { token: ownerA.token });
    expect(res.statusCode).toBe(200);
    const mine = (res.json().items as Array<Record<string, unknown>>).filter((i) => i.targetId === id);
    expect(mine.map((i) => i.action)).toEqual([
      'staff.deactivate',
      'staff.update',
      'staff.password_reset',
      'staff.create',
    ]);
    expect(mine[1]!.metadata).toEqual({ role: { from: 'WAITER', to: 'KITCHEN' } });
    expect(mine[3]!.metadata).toEqual({ role: 'WAITER', passwordGenerated: true });
    for (const i of mine) {
      expect(i.actorId).toBe(ownerA.id);
      expect(i.actorName).toBeTypeOf('string');
      expect(i.requestId).toBeTypeOf('string');
      expect(i.ip).toBeTypeOf('string');
    }
    const seqs = (res.json().items as Array<{ seq: number }>).map((i) => i.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));

    expect(res.payload).not.toContain(temp);
    expect(res.payload).not.toContain(resetTemp);
    expect(res.payload).not.toMatch(/argon2|hash/i);
  });

  it('pages with limit and before, without overlap', async () => {
    const first = (await call(slugA, 'GET', '/audit-logs?limit=2', { token: ownerA.token })).json();
    expect(first.items).toHaveLength(2);
    expect(first.nextBefore).toBe(first.items[1].seq);
    const second = (
      await call(slugA, 'GET', `/audit-logs?limit=2&before=${first.nextBefore}`, { token: ownerA.token })
    ).json();
    expect(second.items.length).toBeGreaterThan(0);
    const firstSeqs = new Set(first.items.map((i: { seq: number }) => i.seq));
    for (const i of second.items) {
      expect(firstSeqs.has(i.seq)).toBe(false);
      expect(i.seq).toBeLessThan(first.nextBefore);
    }
  });

  it('rejects silly paging values', async () => {
    for (const q of ['limit=0', 'limit=1000', 'limit=abc', 'before=-5']) {
      expect((await call(slugA, 'GET', `/audit-logs?${q}`, { token: ownerA.token })).statusCode, q).toBe(400);
    }
  });

  it('shows each restaurant only its own history', async () => {
    const m = await createViaApi('WAITER');
    const b = (await call(slugB, 'GET', '/audit-logs?limit=100', { token: ownerB.token })).json();
    expect(JSON.stringify(b)).not.toContain(m.id);
    // Everything B can see is exactly what B owns: its own rows in the database, and nothing of A's.
    expect(b.items.length).toBe(Math.min(100, await auditCount(tenantB)));
  });

  it('the app role can add and read history, but not edit it, erase it, or write into another restaurant', async () => {
    const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(appDb.db, tenantA, fn);
    expect(await pgCode(inA((tx) => tx.execute(sql`update audit_logs set action = 'tampered'`)))).toBe(
      '42501',
    );
    expect(await pgCode(inA((tx) => tx.execute(sql`delete from audit_logs`)))).toBe('42501');
    expect(await pgCode(inA((tx) => tx.execute(sql`truncate audit_logs`)))).toBe('42501');
    expect(
      await pgCode(
        inA((tx) =>
          tx.execute(sql`insert into audit_logs (tenant_id, action) values (${tenantB}, 'forged')`),
        ),
      ),
    ).toBe('42501'); // row-level security refuses a row for a restaurant that is not ours
    const rows = await inA((tx) => tx.execute(sql`select count(*)::int as c from audit_logs`));
    expect((rows.rows[0] as { c: number }).c).toBeGreaterThan(0);
    expect(await auditCount(tenantA, 'tampered')).toBe(0);
  });
});
