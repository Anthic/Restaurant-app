import { config } from 'dotenv';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import * as argon2 from 'argon2';
import { eq, inArray } from 'drizzle-orm';
import { authenticator } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  createDb,
  plans,
  recoveryCodes,
  refreshTokens,
  staff,
  tenants,
  withTenant,
  type DbHandle,
} from '@ros/db';
import { loadEnv } from '../src/config/env';

/**
 * The app is loaded from dist/ (built by `nest build`, which `pnpm test` runs first). Nest's dependency
 * injection needs the decorator metadata that tsc emits; vitest's own compiler drops it. As a bonus
 * the test runs the code that actually ships.
 *
 * Real end-to-end test: the real app (same plugins, guards and error filter as production)
 * against a real Postgres, as the restricted ros_app role. Needs: docker compose up + db:migrate.
 * It creates its own tenants and deletes them afterwards, so it never touches the demo data.
 */
config({ path: resolve(__dirname, '../../../.env') });
process.env.RATE_LIMIT_MAX = '100000'; // many requests from one IP in a few seconds
process.env.JWT_ACCESS_SECRET ??= randomBytes(32).toString('base64');
process.env.AUTH_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
process.env.REDIS_URL = '';
const PASSWORD = 'Correct-Horse-9';
const DAY = 86_400_000;
const run = randomBytes(3).toString('hex');
const slugA = `it-a-${run}`;
const slugB = `it-b-${run}`;

let app: NestFastifyApplication;
let admin: DbHandle; // owner role: sets up and cleans up test data
let appDb: DbHandle; // ros_app role: what the API uses, subject to RLS
let tenantA: string;
let tenantB: string;
let hash: string;
const tenantIds: string[] = [];

async function mkStaff(
  tenantId: string,
  name: string,
  role: 'OWNER' | 'MANAGER' | 'KITCHEN' | 'WAITER',
  extra: { createdAt?: Date } = {},
) {
  const email = `${name}-${run}@it.test`;
  const [row] = await admin.db
    .insert(staff)
    .values({ tenantId, email, name, role, passwordHash: hash, ...extra })
    .returning();
  return { id: row!.id, email };
}

const call = (
  slug: string,
  method: 'GET' | 'POST',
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

/**
 * A valid TOTP code for the NEXT 30-second window, so one test can use two different codes without waiting.
 * clone() makes a separate instance: the global `authenticator` is shared with the running app and must not change.
 */
function nextCode(secret: string) {
  return authenticator.clone({ epoch: Date.now() + 30_000 }).generate(secret);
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
      { slug: slugA, name: 'IT A', planId: plan!.id, status: 'ACTIVE' },
      { slug: slugB, name: 'IT B', planId: plan!.id, status: 'ACTIVE' },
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
});

afterAll(async () => {
  await app?.close();
  if (tenantIds.length) {
    await admin.db.delete(refreshTokens).where(inArray(refreshTokens.tenantId, tenantIds));
    await admin.db.delete(recoveryCodes).where(inArray(recoveryCodes.tenantId, tenantIds));
    await admin.db.delete(staff).where(inArray(staff.tenantId, tenantIds));
    await admin.db.delete(tenants).where(inArray(tenants.id, tenantIds));
  }
  await admin?.pool.end();
  await appDb?.pool.end();
});

describe('login and sessions', () => {
  it('sets the refresh token ONLY in an httpOnly, SameSite=Strict cookie', async () => {
    const u = await mkStaff(tenantA, 'cookie', 'MANAGER');
    const res = await login(slugA, u.email);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('OK');
    expect(body.accessToken).toBeTypeOf('string');
    expect(JSON.stringify(body)).not.toContain('refreshToken');

    const c = res.cookies.find((x) => x.name === 'ros_rt')!;
    expect(c).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/auth' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-request-id']).toBeTypeOf('string');
  });

  it('gives the same generic 401 for a wrong password and for an unknown user', async () => {
    const u = await mkStaff(tenantA, 'generic', 'MANAGER');
    const wrong = await login(slugA, u.email, 'nope-nope-nope');
    const unknown = await login(slugA, `nobody-${run}@it.test`);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('AUTH_INVALID_CREDENTIALS');
    expect(unknown.json().error.code).toBe('AUTH_INVALID_CREDENTIALS');
    expect(wrong.json().error.message).toBe(unknown.json().error.message);
  });

  it('locks the account after 5 failures, even for the correct password', async () => {
    const u = await mkStaff(tenantA, 'locker', 'MANAGER');
    for (let i = 0; i < 5; i++) expect((await login(slugA, u.email, 'wrong-wrong-1')).statusCode).toBe(401);

    const correct = await login(slugA, u.email);
    expect(correct.statusCode).toBe(401); // locked: the right password no longer works
    expect(correct.json().error.code).toBe('AUTH_INVALID_CREDENTIALS'); // and it does not say "locked"

    const [row] = await admin.db.select().from(staff).where(eq(staff.id, u.id));
    expect(row!.failedLoginCount).toBeGreaterThanOrEqual(5);
    expect(row!.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it('rotates the refresh token, and a reused one revokes the whole family', async () => {
    const u = await mkStaff(tenantA, 'refresher', 'MANAGER');
    const c1 = cookieOf(await login(slugA, u.email))!;

    const r2 = await call(slugA, 'POST', '/auth/refresh', { cookie: c1 });
    expect(r2.statusCode).toBe(200);
    const c2 = cookieOf(r2)!;
    expect(c2).not.toBe(c1);

    // Attacker replays the OLD token: rejected...
    expect((await call(slugA, 'POST', '/auth/refresh', { cookie: c1 })).statusCode).toBe(401);
    // ...and the NEW one (held by the real user) is revoked too, so both must log in again.
    expect((await call(slugA, 'POST', '/auth/refresh', { cookie: c2 })).statusCode).toBe(401);
  });

  it('refresh with no cookie and no body is a clean 401, not a 400', async () => {
    const res = await call(slugA, 'POST', '/auth/refresh');
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_REFRESH_INVALID');
  });

  it('logout revokes the refresh token', async () => {
    const u = await mkStaff(tenantA, 'leaver', 'MANAGER');
    const c1 = cookieOf(await login(slugA, u.email))!;
    expect((await call(slugA, 'POST', '/auth/logout', { cookie: c1 })).statusCode).toBe(204);
    expect((await call(slugA, 'POST', '/auth/refresh', { cookie: c1 })).statusCode).toBe(401);
  });
});

describe('access control', () => {
  it('rejects a missing or garbage token', async () => {
    expect((await call(slugA, 'GET', '/auth/me')).statusCode).toBe(401);
    expect((await call(slugA, 'GET', '/auth/me', { token: 'garbage' })).statusCode).toBe(401);
  });

  it('a token from one restaurant is useless at another', async () => {
    const a = await mkStaff(tenantA, 'xa', 'OWNER');
    const b = await mkStaff(tenantB, 'xb', 'OWNER');
    const tokA = (await login(slugA, a.email)).json().accessToken;
    const tokB = (await login(slugB, b.email)).json().accessToken;

    expect((await call(slugA, 'GET', '/auth/me', { token: tokA })).statusCode).toBe(200);
    expect((await call(slugB, 'GET', '/auth/me', { token: tokA })).statusCode).toBe(401);
    expect((await call(slugA, 'GET', '/auth/me', { token: tokB })).statusCode).toBe(401);
  });

  it('a switched-off staff member loses access immediately, not when the token expires', async () => {
    const u = await mkStaff(tenantA, 'fired', 'MANAGER');
    const tok = (await login(slugA, u.email)).json().accessToken;
    expect((await call(slugA, 'GET', '/auth/me', { token: tok })).statusCode).toBe(200);

    await admin.db.update(staff).set({ isActive: false }).where(eq(staff.id, u.id));
    expect((await call(slugA, 'GET', '/auth/me', { token: tok })).statusCode).toBe(401);
  });

  it('the public menu needs a restaurant but no login', async () => {
    expect((await call(slugA, 'GET', '/menu')).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/menu' })).statusCode).toBe(404); // no tenant given
  });
});

describe('two-factor', () => {
  it('full flow: setup, enable, login needs a code, replay is blocked, recovery code works once', async () => {
    const u = await mkStaff(tenantA, 'mfa', 'OWNER');
    const tok = (await login(slugA, u.email)).json().accessToken;

    const setup = (await call(slugA, 'POST', '/auth/2fa/setup', { token: tok })).json();
    const secret: string = setup.manualKey;
    expect(setup.qrDataUrl).toMatch(/^data:image\/png/);

    expect(
      (await call(slugA, 'POST', '/auth/2fa/enable', { token: tok, body: { code: '000000' } })).statusCode,
    ).toBe(400);
    const enable = await call(slugA, 'POST', '/auth/2fa/enable', {
      token: tok,
      body: { code: authenticator.generate(secret) },
    });
    expect(enable.statusCode).toBe(200);
    const recovery: string[] = enable.json().recoveryCodes;
    expect(recovery).toHaveLength(8);

    // The secret is encrypted at rest, never stored as typed.
    const [row] = await admin.db.select().from(staff).where(eq(staff.id, u.id));
    expect(row!.totpSecretEnc).toBeTruthy();
    expect(row!.totpSecretEnc).not.toContain(secret);

    // Password alone no longer gives a session.
    const second = await login(slugA, u.email);
    expect(second.json()).toMatchObject({ status: 'MFA_REQUIRED' });
    expect(second.json().accessToken).toBeUndefined();

    // A valid code from the next window works once...
    const code = nextCode(secret);
    const ok = await call(slugA, 'POST', '/auth/login/2fa', {
      body: { mfaToken: second.json().mfaToken, code },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().accessToken).toBeTypeOf('string');

    // ...and the SAME code, replayed with a fresh mfa token, is refused.
    const third = (await login(slugA, u.email)).json();
    const replay = await call(slugA, 'POST', '/auth/login/2fa', { body: { mfaToken: third.mfaToken, code } });
    expect(replay.statusCode).toBe(401);

    // A recovery code works once.
    const useRecovery = async () => {
      const m = (await login(slugA, u.email)).json().mfaToken;
      return call(slugA, 'POST', '/auth/login/2fa', { body: { mfaToken: m, code: recovery[0] } });
    };
    expect((await useRecovery()).statusCode).toBe(200);
    expect((await useRecovery()).statusCode).toBe(401);
  });

  it('an mfa token cannot be used as an access token', async () => {
    const u = await mkStaff(tenantA, 'mfatok', 'OWNER');
    const tok = (await login(slugA, u.email)).json().accessToken;
    const secret = (await call(slugA, 'POST', '/auth/2fa/setup', { token: tok })).json().manualKey;
    await call(slugA, 'POST', '/auth/2fa/enable', {
      token: tok,
      body: { code: authenticator.generate(secret) },
    });

    const mfaToken = (await login(slugA, u.email)).json().mfaToken;
    expect((await call(slugA, 'GET', '/auth/me', { token: mfaToken })).statusCode).toBe(401);
  });

  it('waiters and kitchen staff cannot enrol in 2FA', async () => {
    const w = await mkStaff(tenantA, 'waiter', 'WAITER');
    const tok = (await login(slugA, w.email)).json().accessToken;
    const res = await call(slugA, 'POST', '/auth/2fa/setup', { token: tok });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('AUTH_2FA_NOT_FOR_ROLE');
  });

  it('an owner past the 7-day grace period is blocked, but may still set 2FA up with the setup token', async () => {
    const u = await mkStaff(tenantA, 'oldowner', 'OWNER', { createdAt: new Date(Date.now() - 10 * DAY) });
    const res = await login(slugA, u.email);
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('MFA_SETUP_REQUIRED');
    expect(res.json().accessToken).toBeUndefined();
    const setupToken: string = res.json().setupToken;

    expect((await call(slugA, 'GET', '/auth/me', { token: setupToken })).statusCode).toBe(401); // not a session
    const setup = await call(slugA, 'POST', '/auth/2fa/setup', { token: setupToken });
    expect(setup.statusCode).toBe(200);
    const enable = await call(slugA, 'POST', '/auth/2fa/enable', {
      token: setupToken,
      body: { code: authenticator.generate(setup.json().manualKey) },
    });
    expect(enable.statusCode).toBe(200);
    expect((await login(slugA, u.email)).json().status).toBe('MFA_REQUIRED'); // no longer blocked
  });
});

describe('database-level isolation of auth data', () => {
  it("restaurant B cannot read restaurant A's refresh tokens, even by querying the table directly", async () => {
    const u = await mkStaff(tenantA, 'rlsprobe', 'MANAGER');
    await login(slugA, u.email); // creates a refresh_tokens row for tenant A

    const asA = await withTenant(appDb.db, tenantA, (tx) => tx.select().from(refreshTokens));
    const asB = await withTenant(appDb.db, tenantB, (tx) => tx.select().from(refreshTokens));
    expect(asA.length).toBeGreaterThan(0);
    expect(asA.every((r) => r.tenantId === tenantA)).toBe(true);
    expect(asB.every((r) => r.tenantId === tenantB)).toBe(true); // B may see its own tokens, never A's
    expect(asB.some((r) => r.tenantId === tenantA)).toBe(false);
    expect(await appDb.db.select().from(refreshTokens)).toHaveLength(0); // no tenant set: fails closed
  });
});
describe('login throttling (per client address)', () => {
  const apps: NestFastifyApplication[] = [];

  /** A second, separate app with its own settings (ConfigModule reads process.env when the app is created). */
  async function appWith(env: Record<string, string>) {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      const { createApp } = (await import(
        resolve(__dirname, '../dist/app.setup')
      )) as typeof import('../src/app.setup');
      const a = await createApp(loadEnv());
      await a.init();
      await a.getHttpAdapter().getInstance().ready();
      apps.push(a);
      return a;
    } finally {
      for (const [k, v] of Object.entries(saved))
        v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  }

  const loginFrom = (
    a: NestFastifyApplication,
    ip: string,
    email: string,
    password = PASSWORD,
    headers: Record<string, string> = {},
  ) =>
    a.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress: ip,
      headers: { 'x-tenant-slug': slugA, ...headers },
      payload: { email, password },
    });

  afterAll(async () => {
    for (const a of apps) await a.close();
  });

  it('blocks an address after too many failures, even for the right password, with Retry-After', async () => {
    const a = await appWith({ LOGIN_FAIL_MAX: '3' });
    const u = await mkStaff(tenantA, 'thr1', 'MANAGER');
    for (let i = 0; i < 3; i++)
      expect((await loginFrom(a, '198.51.100.1', u.email, 'wrong-wrong-1')).statusCode).toBe(401);

    const blocked = await loginFrom(a, '198.51.100.1', u.email);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toMatchObject({ code: 'AUTH_TOO_MANY_ATTEMPTS' });
    expect(blocked.json().error.requestId).toBeTypeOf('string');
    const wait = Number(blocked.headers['retry-after']);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(900);
  });

  it('is per address: someone else (same restaurant, other device) can still sign in', async () => {
    const a = await appWith({ LOGIN_FAIL_MAX: '3' });
    const u = await mkStaff(tenantA, 'thr2', 'MANAGER');
    for (let i = 0; i < 3; i++)
      await loginFrom(a, '198.51.100.2', `nobody${i}-${run}@it.test`, 'wrong-wrong-1');
    expect((await loginFrom(a, '198.51.100.2', u.email)).statusCode).toBe(429);
    expect((await loginFrom(a, '198.51.100.3', u.email)).statusCode).toBe(200);
  });

  it('counts unknown emails too (this is the "try every account" attack)', async () => {
    const a = await appWith({ LOGIN_FAIL_MAX: '3' });
    for (let i = 0; i < 3; i++)
      await loginFrom(a, '198.51.100.4', `ghost${i}-${run}@it.test`, 'wrong-wrong-1');
    expect((await loginFrom(a, '198.51.100.4', `ghost9-${run}@it.test`)).statusCode).toBe(429);
  });

  it('a successful sign-in does not reset the count', async () => {
    const a = await appWith({ LOGIN_FAIL_MAX: '3' });
    const u = await mkStaff(tenantA, 'thr3', 'MANAGER');
    await loginFrom(a, '198.51.100.5', u.email, 'wrong-wrong-1');
    await loginFrom(a, '198.51.100.5', u.email, 'wrong-wrong-1');
    expect((await loginFrom(a, '198.51.100.5', u.email)).statusCode).toBe(200); // 2 failures so far: allowed
    await loginFrom(a, '198.51.100.5', u.email, 'wrong-wrong-1'); // 3rd failure
    expect((await loginFrom(a, '198.51.100.5', u.email)).statusCode).toBe(429); // the success did not wipe the 2 earlier ones
  });

  it('wrong 2FA codes count against the same limit', async () => {
    const a = await appWith({ LOGIN_FAIL_MAX: '3' });
    const mfa = (ip: string) =>
      a.inject({
        method: 'POST',
        url: '/auth/login/2fa',
        remoteAddress: ip,
        headers: { 'x-tenant-slug': slugA },
        payload: { mfaToken: 'garbage', code: '123456' },
      });
    for (let i = 0; i < 3; i++) expect((await mfa('198.51.100.6')).statusCode).toBe(401);
    expect((await mfa('198.51.100.6')).statusCode).toBe(429);
  });

  it('a made-up X-Forwarded-For does not give an attacker a fresh address', async () => {
    const a = await appWith({ LOGIN_FAIL_MAX: '3' }); // TRUST_PROXY_HOPS defaults to 0: nobody is trusted
    const u = await mkStaff(tenantA, 'thr4', 'MANAGER');
    for (let i = 0; i < 3; i++)
      await loginFrom(a, '198.51.100.7', u.email, 'wrong-wrong-1', { 'x-forwarded-for': `10.0.0.${i}` });
    const spoofed = await loginFrom(a, '198.51.100.7', u.email, PASSWORD, {
      'x-forwarded-for': '203.0.113.200',
    });
    expect(spoofed.statusCode).toBe(429);
  });

  it('behind one trusted proxy, the address the proxy appended is used; anything the client wrote is ignored', async () => {
    const a = await appWith({ LOGIN_FAIL_MAX: '3', TRUST_PROXY_HOPS: '1' });
    const u = await mkStaff(tenantA, 'thr5', 'MANAGER');
    const proxy = '10.0.0.1';
    // The client invents the first entry; the load balancer appends the real address (9.9.9.9) at the end.
    for (let i = 0; i < 3; i++)
      await loginFrom(a, proxy, u.email, 'wrong-wrong-1', { 'x-forwarded-for': `1.1.1.${i}, 9.9.9.9` });

    const sameClient = await loginFrom(a, proxy, u.email, PASSWORD, {
      'x-forwarded-for': '2.2.2.2, 9.9.9.9',
    });
    expect(sameClient.statusCode).toBe(429); // same real address, however the client dresses it up
    const otherClient = await loginFrom(a, proxy, u.email, PASSWORD, {
      'x-forwarded-for': '2.2.2.2, 8.8.8.8',
    });
    expect(otherClient.statusCode).toBe(200); // a different real address is unaffected
  });
});
