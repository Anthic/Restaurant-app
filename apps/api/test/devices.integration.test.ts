import { config } from 'dotenv';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import * as argon2 from 'argon2';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  auditLogs,
  createDb,
  devices,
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
 * PIN + registered device, end to end: the real app, a real Postgres as the restricted ros_app role.
 * Same setup as staff.integration.test.ts (docker compose up + db:migrate + `nest build`).
 * Makes its own two restaurants and deletes them afterwards.
 */
config({ path: resolve(__dirname, '../../../.env') });
process.env.RATE_LIMIT_MAX = '100000';
process.env.LOGIN_FAIL_MAX = '100000';
process.env.REDIS_URL = '';
process.env.SMTP_HOST = ''; // never send real email from a test
process.env.JWT_ACCESS_SECRET ??= randomBytes(32).toString('base64');
process.env.AUTH_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const PASSWORD = 'Correct-Horse-9';
const run = randomBytes(3).toString('hex');
const slugA = `dv-a-${run}`;
const slugB = `dv-b-${run}`;
/** The error body without the per-request id, so two answers can be compared. */
const shape = (r: { json(): { error: Record<string, unknown> } }) => {
  const { requestId: _ignored, ...rest } = r.json().error;
  return rest;
};
const pinHashOf = (pin: string) =>
  argon2.hash(pin, { type: argon2.argon2id, memoryCost: 1024, timeCost: 1, parallelism: 1 });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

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

type Headers = Record<string, string>;
const call = (
  slug: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  o: { token?: string; body?: object; cookie?: string; headers?: Headers } = {},
) =>
  app.inject({
    method,
    url,
    headers: {
      'x-tenant-slug': slug,
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.headers ?? {}),
    },
    ...(o.body ? { payload: o.body } : {}),
    ...(o.cookie ? { cookies: { ros_rt: o.cookie } } : {}),
  });
const cookieOf = (r: { cookies: Array<{ name: string; value: string }> }) =>
  r.cookies.find((c) => c.name === 'ros_rt')?.value;

async function signIn(slug: string, email: string) {
  const r = await call(slug, 'POST', '/auth/login', { body: { email, password: PASSWORD } });
  expect(r.statusCode).toBe(200);
  return { token: r.json().accessToken as string };
}

/** The owner registers a tablet and the tablet enrols: returns what the tablet would keep. */
async function newDevice(slug = slugA, token = ownerA.token, label = 'Kitchen tablet') {
  const c = await call(slug, 'POST', '/devices', { token, body: { label } });
  expect(c.statusCode).toBe(201);
  const e = await call(slug, 'POST', '/auth/device/enroll', { body: { code: c.json().enrollCode } });
  expect(e.statusCode).toBe(201);
  const { deviceId, deviceKey } = e.json() as { deviceId: string; deviceKey: string };
  return {
    id: deviceId,
    key: deviceKey,
    headers: { 'x-device-id': deviceId, 'x-device-key': deviceKey } as Headers,
  };
}
/** A floor member with a PIN the owner set through the API. */
async function floor(role: 'KITCHEN' | 'WAITER' = 'WAITER', pin = '482915') {
  const s = await mkStaff(tenantA, role);
  const r = await call(slugA, 'POST', `/staff/${s.id}/pin`, { token: ownerA.token, body: { pin } });
  expect(r.statusCode).toBe(200);
  return { ...s, pin };
}
const pinLogin = (dev: { headers: Headers }, staffId: string, pin: string, slug = slugA) =>
  call(slug, 'POST', '/auth/pin/login', { headers: dev.headers, body: { staffId, pin } });

const auditCount = async (tenantId: string, action: string) =>
  (
    await admin.db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, action)))
  ).length;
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
      { slug: slugA, name: 'DV A', planId: plan!.id, status: 'ACTIVE' },
      { slug: slugB, name: 'DV B', planId: plan!.id, status: 'ACTIVE' },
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
    await admin.db.delete(tenants).where(inArray(tenants.id, tenantIds)); // devices + audit go with the tenant
  }
  await admin?.pool.end();
  await appDb?.pool.end();
});

describe('who may manage devices and PINs', () => {
  const someId = '00000000-0000-4000-8000-000000000000';
  const routes = [
    ['GET', '/devices', undefined],
    ['POST', '/devices', { label: 'X' }],
    ['DELETE', `/devices/${someId}`, undefined],
    ['POST', `/staff/${someId}/pin`, {}],
  ] as const;

  it('needs a login', async () => {
    for (const [m, url, body] of routes) {
      expect((await call(slugA, m, url, body ? { body } : {})).statusCode, `${m} ${url}`).toBe(401);
    }
  });

  it.each(['MANAGER', 'KITCHEN', 'WAITER'] as const)('a %s gets 403 on every one of them', async (role) => {
    const u = await mkStaff(tenantA, role);
    const { token } = await signIn(slugA, u.email);
    for (const [m, url, body] of routes) {
      const r = await call(slugA, m, url, { token, ...(body ? { body } : {}) });
      expect(r.statusCode, `${m} ${url}`).toBe(403);
    }
  });
});

describe('registering a device', () => {
  it('gives the owner a one-time code and stores only its hash', async () => {
    const r = await call(slugA, 'POST', '/devices', { token: ownerA.token, body: { label: 'Bar tablet' } });
    expect(r.statusCode).toBe(201);
    const body = r.json();
    expect(body.enrollCode).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
    expect(body.device).toMatchObject({ label: 'Bar tablet', status: 'PENDING' });
    expect(JSON.stringify(body)).not.toMatch(/hash/i);

    const [row] = await admin.db.select().from(devices).where(eq(devices.id, body.device.id));
    expect(row!.enrollCodeHash).toBe(sha((body.enrollCode as string).replace('-', '')));
    expect(JSON.stringify(row)).not.toContain(body.enrollCode); // the code itself is nowhere in the database
    expect(row!.keyHash).toBeNull();
    expect(row!.tenantId).toBe(tenantA);
    expect(await auditCount(tenantA, 'device.create')).toBeGreaterThan(0);
  });

  it('needs a label, and ignores a tenantId smuggled into the body', async () => {
    expect((await call(slugA, 'POST', '/devices', { token: ownerA.token, body: {} })).statusCode).toBe(400);
    const r = await call(slugA, 'POST', '/devices', {
      token: ownerA.token,
      body: { label: 'Sneaky', tenantId: tenantB },
    });
    expect(r.statusCode).toBe(201);
    const [row] = await admin.db.select().from(devices).where(eq(devices.id, r.json().device.id));
    expect(row!.tenantId).toBe(tenantA);
  });

  it('lists devices with a status and never a secret', async () => {
    await newDevice(slugA, ownerA.token, 'Listed tablet');
    const r = await call(slugA, 'GET', '/devices', { token: ownerA.token });
    expect(r.statusCode).toBe(200);
    const list = r.json() as Array<{ label: string; status: string }>;
    expect(list.find((d) => d.label === 'Listed tablet')?.status).toBe('ACTIVE');
    expect(JSON.stringify(list)).not.toMatch(/hash|key/i);
  });

  it('caps how many devices one restaurant can hold', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      tenantId: tenantB,
      label: `filler ${i}`,
      enrollCodeHash: sha(`filler-${run}-${i}`),
      enrollExpiresAt: new Date(Date.now() + 600_000),
    }));
    await admin.db.insert(devices).values(rows);
    try {
      const r = await call(slugB, 'POST', '/devices', {
        token: ownerB.token,
        body: { label: 'one too many' },
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('DEVICE_LIMIT');
    } finally {
      await admin.db.delete(devices).where(eq(devices.tenantId, tenantB));
    }
  });
});

describe('enrolling a tablet', () => {
  it('trades the code for a key once, and keeps only the key hash', async () => {
    const c = await call(slugA, 'POST', '/devices', { token: ownerA.token, body: { label: 'T1' } });
    const code = c.json().enrollCode as string;
    // people type it from a screen: lower case and no dash must work
    const e = await call(slugA, 'POST', '/auth/device/enroll', {
      body: { code: code.toLowerCase().replace('-', ' ') },
    });
    expect(e.statusCode).toBe(201);
    const { deviceId, deviceKey, label } = e.json();
    expect(label).toBe('T1');
    expect(deviceKey.length).toBeGreaterThanOrEqual(40);
    expect(e.headers['cache-control']).toContain('no-store');

    const [row] = await admin.db.select().from(devices).where(eq(devices.id, deviceId));
    expect(row!.keyHash).toBe(sha(deviceKey));
    expect(JSON.stringify(row)).not.toContain(deviceKey);
    expect(row!.enrollCodeHash).toBeNull(); // the code is spent
    expect(row!.enrolledAt).not.toBeNull();
    expect(await auditCount(tenantA, 'device.enroll')).toBeGreaterThan(0);

    const again = await call(slugA, 'POST', '/auth/device/enroll', { body: { code } });
    expect(again.statusCode).toBe(401);
    expect(again.json().error.code).toBe('DEVICE_ENROLL_INVALID');
  });

  it('answers wrong, expired and other-restaurant codes the same way', async () => {
    const c = await call(slugA, 'POST', '/devices', { token: ownerA.token, body: { label: 'T2' } });
    const code = c.json().enrollCode as string;

    const wrong = await call(slugA, 'POST', '/auth/device/enroll', { body: { code: 'AAAAA-AAAAA' } });
    const otherShop = await call(slugB, 'POST', '/auth/device/enroll', { body: { code } });
    await admin.db
      .update(devices)
      .set({ enrollExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(devices.id, c.json().device.id));
    const expired = await call(slugA, 'POST', '/auth/device/enroll', { body: { code } });

    for (const r of [wrong, otherShop, expired]) {
      expect(r.statusCode).toBe(401);
      expect(r.json().error.code).toBe('DEVICE_ENROLL_INVALID');
    }
    expect(shape(wrong)).toEqual(shape(otherShop));
    expect(shape(wrong)).toEqual(shape(expired));
  });

  it('rejects malformed codes before touching the database', async () => {
    for (const body of [{}, { code: '' }, { code: 'SHORT' }, { code: 'X'.repeat(50) }, { code: 12345 }]) {
      expect((await call(slugA, 'POST', '/auth/device/enroll', { body })).statusCode).toBe(400);
    }
  });

  it('lets only one of two tablets racing for the same code win', async () => {
    const c = await call(slugA, 'POST', '/devices', { token: ownerA.token, body: { label: 'Race' } });
    const code = c.json().enrollCode as string;
    const rs = await Promise.all(
      Array.from({ length: 6 }, () => call(slugA, 'POST', '/auth/device/enroll', { body: { code } })),
    );
    expect(rs.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode === 401)).toHaveLength(5);
  });
});

describe('the tablet proving itself', () => {
  it('needs a valid id and key', async () => {
    const dev = await newDevice();
    const bad: Headers[] = [
      {},
      { 'x-device-id': dev.id },
      { 'x-device-key': dev.key },
      { 'x-device-id': 'not-a-uuid', 'x-device-key': dev.key },
      { 'x-device-id': dev.id, 'x-device-key': 'wrong'.repeat(10) },
      { 'x-device-id': '00000000-0000-4000-8000-000000000000', 'x-device-key': dev.key },
    ];
    for (const headers of bad) {
      const r = await call(slugA, 'GET', '/auth/device/staff', { headers });
      expect(r.statusCode).toBe(401);
      expect(r.json().error.code).toBe('DEVICE_INVALID');
    }
    expect((await call(slugA, 'GET', '/auth/device/staff', { headers: dev.headers })).statusCode).toBe(200);
  });

  it('is useless in another restaurant', async () => {
    const dev = await newDevice();
    const r = await call(slugB, 'GET', '/auth/device/staff', { headers: dev.headers });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe('DEVICE_INVALID');
  });

  it('shows only active kitchen and waiter staff who have a PIN, and nothing sensitive', async () => {
    const dev = await newDevice();
    const withPin = await floor('KITCHEN');
    const noPin = await mkStaff(tenantA, 'WAITER', 'nopin');
    const off = await floor('WAITER');
    await admin.db.update(staff).set({ isActive: false }).where(eq(staff.id, off.id));
    const mgr = await mkStaff(tenantA, 'MANAGER');
    await admin.db.update(staff).set({ pinHash: hash }).where(eq(staff.id, mgr.id));
    const otherShop = await mkStaff(tenantB, 'WAITER');
    await admin.db.update(staff).set({ pinHash: hash }).where(eq(staff.id, otherShop.id));

    const r = await call(slugA, 'GET', '/auth/device/staff', { headers: dev.headers });
    const list = r.json() as Array<{ id: string; name: string; role: string }>;
    const ids = list.map((s) => s.id);
    expect(ids).toContain(withPin.id);
    for (const hidden of [noPin.id, off.id, mgr.id, ownerA.id, otherShop.id])
      expect(ids).not.toContain(hidden);
    expect(list.every((s) => ['KITCHEN', 'WAITER'].includes(s.role))).toBe(true);
    expect(Object.keys(list[0]!).sort()).toEqual(['id', 'name', 'role']); // no email, no hash
  });
});

describe('setting a PIN', () => {
  it('lets the owner choose one, and stores only an argon2 hash', async () => {
    const s = await mkStaff(tenantA, 'WAITER');
    const r = await call(slugA, 'POST', `/staff/${s.id}/pin`, {
      token: ownerA.token,
      body: { pin: '482915' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({}); // nothing to show: the owner already knows it

    const [row] = await admin.db.select().from(staff).where(eq(staff.id, s.id));
    expect(row!.pinHash).toMatch(/^\$argon2id\$/);
    expect(row!.pinHash).not.toContain('482915');
    const list = (await call(slugA, 'GET', '/staff', { token: ownerA.token })).json() as Array<{
      id: string;
      hasPin: boolean;
    }>;
    expect(list.find((x) => x.id === s.id)?.hasPin).toBe(true);
    expect(JSON.stringify(list)).not.toContain('argon2');
    expect(await auditCount(tenantA, 'staff.pin_set')).toBeGreaterThan(0);
  });

  it('makes a random one, shown once, when none is given', async () => {
    const s = await mkStaff(tenantA, 'KITCHEN');
    const r = await call(slugA, 'POST', `/staff/${s.id}/pin`, { token: ownerA.token, body: {} });
    expect(r.statusCode).toBe(200);
    expect(r.json().pin).toMatch(/^\d{6}$/);
    const dev = await newDevice();
    expect((await pinLogin(dev, s.id, r.json().pin)).statusCode).toBe(200);
  });

  it('refuses weak or malformed PINs', async () => {
    const s = await mkStaff(tenantA, 'WAITER');
    for (const pin of ['111111', '123456', '000000', '121212']) {
      const r = await call(slugA, 'POST', `/staff/${s.id}/pin`, { token: ownerA.token, body: { pin } });
      expect(r.statusCode, pin).toBe(400);
      expect(r.json().error.code).toBe('STAFF_PIN_TOO_WEAK');
    }
    for (const pin of ['12345', '1234567', 'abcdef', '12 456']) {
      expect(
        (await call(slugA, 'POST', `/staff/${s.id}/pin`, { token: ownerA.token, body: { pin } })).statusCode,
        pin,
      ).toBe(400);
    }
    const [row] = await admin.db.select().from(staff).where(eq(staff.id, s.id));
    expect(row!.pinHash).toBeNull();
  });

  it('is for kitchen and waiter only, never owners, and never another restaurant', async () => {
    const mgr = await mkStaff(tenantA, 'MANAGER');
    const r1 = await call(slugA, 'POST', `/staff/${mgr.id}/pin`, {
      token: ownerA.token,
      body: { pin: '482915' },
    });
    expect(r1.statusCode).toBe(400);
    expect(r1.json().error.code).toBe('STAFF_PIN_NOT_FOR_ROLE');
    expect(
      (await call(slugA, 'POST', `/staff/${ownerA.id}/pin`, { token: ownerA.token, body: { pin: '482915' } }))
        .statusCode,
    ).toBe(403);
    const foreign = await mkStaff(tenantB, 'WAITER');
    expect(
      (
        await call(slugA, 'POST', `/staff/${foreign.id}/pin`, {
          token: ownerA.token,
          body: { pin: '482915' },
        })
      ).statusCode,
    ).toBe(404);
  });
});

describe('signing in with a PIN', () => {
  it('works on a registered device and gives the same kind of session as a password login', async () => {
    const dev = await newDevice();
    const w = await floor('WAITER');
    const r = await pinLogin(dev, w.id, w.pin);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'OK', user: { id: w.id, role: 'WAITER' } });
    expect(r.json().refreshToken).toBeUndefined(); // the refresh token only ever travels in the cookie
    expect(r.headers['cache-control']).toContain('no-store');
    const me = await call(slugA, 'GET', '/auth/me', { token: r.json().accessToken });
    expect(me.json()).toMatchObject({ id: w.id, role: 'WAITER' });
    expect((await call(slugA, 'GET', '/staff', { token: r.json().accessToken })).statusCode).toBe(403);
  });

  it('refuses an unregistered device BEFORE looking at the PIN', async () => {
    const w = await floor('WAITER');
    const r = await call(slugA, 'POST', '/auth/pin/login', { body: { staffId: w.id, pin: w.pin } });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe('DEVICE_INVALID');
    const [row] = await admin.db.select().from(staff).where(eq(staff.id, w.id));
    expect(row!.failedLoginCount).toBe(0); // the PIN was never checked, so nothing was counted
  });

  it('gives one identical answer for wrong PIN, no PIN, unknown person and the wrong kind of account', async () => {
    const dev = await newDevice();
    const w = await floor('WAITER');
    const noPin = await mkStaff(tenantA, 'WAITER', 'nopin');
    // A manager and a second owner who somehow HAVE a PIN hash: their real PIN must still be refused.
    const mgr = await mkStaff(tenantA, 'MANAGER');
    await admin.db
      .update(staff)
      .set({ pinHash: await pinHashOf('482915') })
      .where(eq(staff.id, mgr.id));
    const owner2 = await mkStaff(tenantA, 'OWNER');
    await admin.db
      .update(staff)
      .set({ pinHash: await pinHashOf('482915') })
      .where(eq(staff.id, owner2.id));
    const off = await floor('WAITER');
    await admin.db.update(staff).set({ isActive: false }).where(eq(staff.id, off.id));

    const answers = await Promise.all([
      pinLogin(dev, w.id, '908172'),
      pinLogin(dev, noPin.id, '482915'),
      pinLogin(dev, '00000000-0000-4000-8000-000000000000', '482915'),
      pinLogin(dev, mgr.id, '482915'),
      pinLogin(dev, owner2.id, '482915'),
      pinLogin(dev, off.id, off.pin),
    ]);
    for (const a of answers) {
      expect(a.statusCode).toBe(401);
      expect(shape(a)).toEqual(shape(answers[0]!));
    }
    expect(answers[0]!.json().error.code).toBe('AUTH_INVALID_CREDENTIALS');
  });

  it('validates the body', async () => {
    const dev = await newDevice();
    const w = await floor('WAITER');
    for (const body of [
      {},
      { staffId: w.id },
      { pin: '482915' },
      { staffId: 'x', pin: '482915' },
      { staffId: w.id, pin: '4829' },
      { staffId: w.id, pin: 482915 },
    ]) {
      const r = await call(slugA, 'POST', '/auth/pin/login', { headers: dev.headers, body });
      expect(r.statusCode).toBe(400);
    }
  });

  it('locks a person after 5 wrong PINs, and the owner resetting the PIN unlocks them', async () => {
    const dev = await newDevice();
    const w = await floor('WAITER');
    for (let i = 0; i < 5; i++) expect((await pinLogin(dev, w.id, '908172')).statusCode).toBe(401);
    expect((await pinLogin(dev, w.id, w.pin)).statusCode).toBe(401); // right PIN, still locked
    const [locked] = await admin.db.select().from(staff).where(eq(staff.id, w.id));
    expect(locked!.lockedUntil!.getTime()).toBeGreaterThan(Date.now());

    const reset = await call(slugA, 'POST', `/staff/${w.id}/pin`, {
      token: ownerA.token,
      body: { pin: '735190' },
    });
    expect(reset.statusCode).toBe(200);
    expect((await pinLogin(dev, w.id, '735190')).statusCode).toBe(200);
  });

  it('does not let parallel guesses slip past the lockout', async () => {
    const dev = await newDevice();
    const w = await floor('KITCHEN');
    await Promise.all(Array.from({ length: 12 }, () => pinLogin(dev, w.id, '908172')));
    const [row] = await admin.db.select().from(staff).where(eq(staff.id, w.id));
    expect(row!.lockedUntil).not.toBeNull();
    expect((await pinLogin(dev, w.id, w.pin)).statusCode).toBe(401);
  });

  it('stops working when the person is switched off', async () => {
    const dev = await newDevice();
    const w = await floor('WAITER');
    const ok = await pinLogin(dev, w.id, w.pin);
    expect(ok.statusCode).toBe(200);
    await call(slugA, 'PATCH', `/staff/${w.id}`, { token: ownerA.token, body: { isActive: false } });
    expect((await pinLogin(dev, w.id, w.pin)).statusCode).toBe(401);
    expect((await call(slugA, 'GET', '/auth/me', { token: ok.json().accessToken })).statusCode).toBe(401);
  });

  it('only signs in staff of the restaurant the device belongs to', async () => {
    const devA = await newDevice();
    const foreign = await mkStaff(tenantB, 'WAITER');
    await admin.db
      .update(staff)
      .set({
        pinHash: await argon2.hash('482915', {
          type: argon2.argon2id,
          memoryCost: 1024,
          timeCost: 1,
          parallelism: 1,
        }),
      })
      .where(eq(staff.id, foreign.id));
    expect((await pinLogin(devA, foreign.id, '482915', slugA)).statusCode).toBe(401); // RLS: not found
    expect((await pinLogin(devA, foreign.id, '482915', slugB)).statusCode).toBe(401); // device is not theirs
  });
});

describe('once a PIN is set, the password stops working', () => {
  it('lets floor staff use a password until they have a PIN, never after', async () => {
    const s = await mkStaff(tenantA, 'WAITER');
    const login = () => call(slugA, 'POST', '/auth/login', { body: { email: s.email, password: PASSWORD } });
    expect((await login()).statusCode).toBe(200);
    await call(slugA, 'POST', `/staff/${s.id}/pin`, { token: ownerA.token, body: { pin: '482915' } });
    const r = await login();
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe('AUTH_INVALID_CREDENTIALS');
    const [row] = await admin.db.select().from(staff).where(eq(staff.id, s.id));
    expect(row!.failedLoginCount).toBe(0); // not a "wrong password", so it does not lock anyone
  });

  it('leaves managers and owners on password (+2FA)', async () => {
    const m = await mkStaff(tenantA, 'MANAGER');
    expect(
      (await call(slugA, 'POST', '/auth/login', { body: { email: m.email, password: PASSWORD } })).statusCode,
    ).toBe(200);
    expect(
      (await call(slugA, 'POST', '/auth/login', { body: { email: ownerA.email, password: PASSWORD } }))
        .statusCode,
    ).toBe(200);
  });

  it('signs the person out of everything when the PIN changes', async () => {
    const dev = await newDevice();
    const w = await floor('WAITER');
    const s = await pinLogin(dev, w.id, w.pin);
    const cookie = cookieOf(s)!;
    await call(slugA, 'POST', `/staff/${w.id}/pin`, { token: ownerA.token, body: { pin: '735190' } });
    const r = await call(slugA, 'POST', '/auth/refresh', { cookie });
    expect(r.statusCode).toBe(401);
  });
});

describe('a PIN session', () => {
  it('lasts one shift, not two weeks, and survives refreshing', async () => {
    const dev = await newDevice();
    const w = await floor('WAITER');
    const s = await pinLogin(dev, w.id, w.pin);
    const cookie = s.cookies.find((c) => c.name === 'ros_rt')!;
    expect(cookie.maxAge).toBe(12 * 3600);

    const rows = await admin.db.select().from(refreshTokens).where(eq(refreshTokens.staffId, w.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.deviceId).toBe(dev.id);
    const left = rows[0]!.expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(11.9 * 3600_000);
    expect(left).toBeLessThan(12.1 * 3600_000);

    const next = await call(slugA, 'POST', '/auth/refresh', { cookie: cookie.value });
    expect(next.statusCode).toBe(200);
    expect(next.cookies.find((c) => c.name === 'ros_rt')!.maxAge).toBe(12 * 3600); // still a shift session
    const after = await admin.db.select().from(refreshTokens).where(eq(refreshTokens.staffId, w.id));
    expect(after.every((r) => r.deviceId === dev.id)).toBe(true); // the link to the device is kept
    expect(Math.max(...after.map((r) => r.expiresAt.getTime())) - Date.now()).toBeLessThan(12.1 * 3600_000);
  });

  it('keeps password sessions at their normal length', async () => {
    const r = await call(slugA, 'POST', '/auth/login', { body: { email: ownerA.email, password: PASSWORD } });
    expect(r.cookies.find((c) => c.name === 'ros_rt')!.maxAge).toBe(14 * 86_400);
  });

  it('records the time the device was last used', async () => {
    const dev = await newDevice();
    const w = await floor('WAITER');
    await pinLogin(dev, w.id, w.pin);
    const [d] = await admin.db.select().from(devices).where(eq(devices.id, dev.id));
    expect(d!.lastSeenAt).not.toBeNull();
  });
});

describe('revoking a device', () => {
  it('stops it signing anyone in and ends every session that began on it', async () => {
    const dev = await newDevice();
    const other = await newDevice(slugA, ownerA.token, 'Other tablet');
    const w = await floor('WAITER');
    const w2 = await floor('KITCHEN');
    const s = await pinLogin(dev, w.id, w.pin);
    const s2 = await pinLogin(other, w2.id, w2.pin);

    const del = await call(slugA, 'DELETE', `/devices/${dev.id}`, { token: ownerA.token });
    expect(del.statusCode).toBe(204);

    const again = await pinLogin(dev, w.id, w.pin);
    expect(again.statusCode).toBe(401);
    expect(again.json().error.code).toBe('DEVICE_INVALID');
    expect((await call(slugA, 'GET', '/auth/device/staff', { headers: dev.headers })).statusCode).toBe(401);
    expect((await call(slugA, 'POST', '/auth/refresh', { cookie: cookieOf(s)! })).statusCode).toBe(401);
    // the other tablet is untouched
    expect((await call(slugA, 'POST', '/auth/refresh', { cookie: cookieOf(s2)! })).statusCode).toBe(200);
    expect(await auditCount(tenantA, 'device.revoke')).toBeGreaterThan(0);
  });

  it('cancels a code that was never used', async () => {
    const c = await call(slugA, 'POST', '/devices', { token: ownerA.token, body: { label: 'Never used' } });
    await call(slugA, 'DELETE', `/devices/${c.json().device.id}`, { token: ownerA.token });
    const e = await call(slugA, 'POST', '/auth/device/enroll', { body: { code: c.json().enrollCode } });
    expect(e.statusCode).toBe(401);
  });

  it('answers 404 for a second revoke, a made-up id and another restaurant', async () => {
    const dev = await newDevice();
    const foreign = await newDevice(slugB, ownerB.token, 'B tablet');
    expect((await call(slugA, 'DELETE', `/devices/${dev.id}`, { token: ownerA.token })).statusCode).toBe(204);
    expect((await call(slugA, 'DELETE', `/devices/${dev.id}`, { token: ownerA.token })).statusCode).toBe(404);
    expect(
      (await call(slugA, 'DELETE', '/devices/00000000-0000-4000-8000-000000000000', { token: ownerA.token }))
        .statusCode,
    ).toBe(404);
    expect((await call(slugA, 'DELETE', `/devices/${foreign.id}`, { token: ownerA.token })).statusCode).toBe(
      404,
    );
    expect((await call(slugB, 'GET', '/auth/device/staff', { headers: foreign.headers })).statusCode).toBe(
      200,
    ); // B is untouched
    expect((await call(slugA, 'DELETE', '/devices/not-a-uuid', { token: ownerA.token })).statusCode).toBe(
      400,
    );
  });
});

describe('the database itself', () => {
  it('keeps devices per restaurant (RLS) and refuses a half-enrolled row', async () => {
    await newDevice();
    const inB = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(appDb.db, tenantB, fn);
    const seen = await inB((tx) => tx.execute(sql`select tenant_id from devices`));
    expect(seen.rows.every((r) => (r as { tenant_id: string }).tenant_id === tenantB)).toBe(true);

    expect(
      await pgCode(
        inB((tx) => tx.execute(sql`insert into devices (tenant_id, label) values (${tenantA}, 'smuggled')`)),
      ),
    ).toBe('42501'); // row-level security stops writing into another restaurant

    expect(
      await pgCode(
        admin.db.insert(devices).values({ tenantId: tenantA, label: 'half', keyHash: sha('x') }), // key but no enrolled_at
      ),
    ).toBe('23514');
  });
});
