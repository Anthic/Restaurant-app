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
  plans,
  recoveryCodes,
  refreshTokens,
  sql,
  staff,
  staffInvites,
  tenants,
  withTenant,
  type DbHandle,
} from '@ros/db';
import { loadEnv } from '../src/config/env';
import { MAIL_TRANSPORT, type DevMailTransport, type MailMessage } from '../src/mail/mail.transport';

/**
 * Invitations end to end: the real app, a real Postgres (as the restricted ros_app role) and the in-memory
 * mail transport, so we can read the email the owner's invitation would have sent.
 * Same setup as the other integration tests (docker compose up + db:migrate + `nest build`).
 */
config({ path: resolve(__dirname, '../../../.env') });
process.env.RATE_LIMIT_MAX = '100000';
process.env.LOGIN_FAIL_MAX = '100000';
process.env.REDIS_URL = '';
// A real SMTP server in your .env must NEVER be used by tests: these would send real emails.
process.env.SMTP_HOST = '';
process.env.WEB_URL_TEMPLATE = 'http://{slug}.localhost:3000';
process.env.INVITE_TTL_HOURS = '48';
process.env.JWT_ACCESS_SECRET ??= randomBytes(32).toString('base64');
process.env.AUTH_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const PASSWORD = 'Correct-Horse-9';
const run = randomBytes(3).toString('hex');
const slugA = `iv-a-${run}`;
const slugB = `iv-b-${run}`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let app: NestFastifyApplication;
let admin: DbHandle;
let appDb: DbHandle;
let mailbox: DevMailTransport;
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
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  o: { token?: string; body?: object } = {},
) =>
  app.inject({
    method,
    url,
    headers: { 'x-tenant-slug': slug, ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
    ...(o.body ? { payload: o.body } : {}),
  });
const login = (slug: string, email: string, password = PASSWORD) =>
  call(slug, 'POST', '/auth/login', { body: { email, password } });

const invite = (body: object, token = ownerA.token, slug = slugA) =>
  call(slug, 'POST', '/staff/invites', { token, body });
const accept = (token: string, password = 'Chosen-Pass-123', slug = slugA) =>
  call(slug, 'POST', '/auth/invite/accept', { body: { token, password } });

/** The emails sent to one address, oldest first. */
const mailsTo = (email: string): MailMessage[] => mailbox.outbox.filter((m) => m.to === email);
const tokenFrom = (m: MailMessage) => /#token=([A-Za-z0-9_-]+)/.exec(m.text)![1]!;
const lastToken = (email: string) => tokenFrom(mailsTo(email).at(-1)!);
let e = 0;
const freshEmail = (label = 'new') => `${label}${++e}-${run}@it.test`;

async function pgCode(p: Promise<unknown>) {
  try {
    await p;
    return null;
  } catch (err) {
    let cur: unknown = err;
    for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
      const c = (cur as { code?: string }).code;
      if (typeof c === 'string') return c;
      cur = (cur as { cause?: unknown }).cause;
    }
    return 'unknown';
  }
}
const inviteRow = async (id: string) =>
  (await admin.db.select().from(staffInvites).where(eq(staffInvites.id, id)))[0]!;
const auditCount = async (tenantId: string, action: string) =>
  (
    await admin.db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, action)))
  ).length;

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
      { slug: slugA, name: 'Cafe A', planId: plan!.id, status: 'ACTIVE' },
      { slug: slugB, name: 'Cafe B', planId: plan!.id, status: 'ACTIVE' },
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
  mailbox = app.get<DevMailTransport>(MAIL_TRANSPORT);

  const a = await mkStaff(tenantA, 'OWNER');
  const b = await mkStaff(tenantB, 'OWNER');
  ownerA = { ...a, token: (await login(slugA, a.email)).json().accessToken };
  ownerB = { ...b, token: (await login(slugB, b.email)).json().accessToken };
});

afterAll(async () => {
  await app?.close();
  if (tenantIds.length) {
    await admin.db.delete(refreshTokens).where(inArray(refreshTokens.tenantId, tenantIds));
    await admin.db.delete(recoveryCodes).where(inArray(recoveryCodes.tenantId, tenantIds));
    await admin.db.delete(staff).where(inArray(staff.tenantId, tenantIds));
    await admin.db.delete(tenants).where(inArray(tenants.id, tenantIds)); // invites and audit go with the tenant
  }
  await admin?.pool.end();
  await appDb?.pool.end();
});

describe('who may invite', () => {
  const someId = '00000000-0000-4000-8000-000000000000';
  const routes = [
    ['GET', '/staff/invites', undefined],
    ['POST', '/staff/invites', { name: 'X', email: 'x@it.test', role: 'WAITER' }],
    ['POST', `/staff/invites/${someId}/resend`, undefined],
    ['DELETE', `/staff/invites/${someId}`, undefined],
  ] as const;

  it.each(['MANAGER', 'KITCHEN', 'WAITER'] as const)(
    'a %s gets 403 on every invitation route',
    async (role) => {
      const u = await mkStaff(tenantA, role);
      const { accessToken } = (await login(slugA, u.email)).json();
      for (const [method, url, body] of routes) {
        const r = await call(slugA, method, url, { token: accessToken, ...(body ? { body } : {}) });
        expect(r.statusCode, `${method} ${url}`).toBe(403);
        expect(r.json().error.code).toBe('AUTH_FORBIDDEN');
      }
    },
  );

  it('nobody signed in gets 401, except on the accept link, which is public', async () => {
    for (const [method, url, body] of routes) {
      const r = await call(slugA, method, url, body ? { body } : {});
      expect(r.statusCode, `${method} ${url}`).toBe(401);
    }
    const open = await accept('x'.repeat(43));
    expect(open.statusCode).toBe(400); // reached the handler: "invalid link", not "sign in"
    expect(open.json().error.code).toBe('INVITE_INVALID');
  });
});

describe('sending an invitation', () => {
  it('stores only a hash of the token, never shows it to the owner, and emails the link', async () => {
    const email = freshEmail('rahim');
    const res = await invite({ name: 'Rahim', email, role: 'WAITER' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.emailSent).toBe(true);
    expect(body.invite).toMatchObject({ email, name: 'Rahim', role: 'WAITER' });
    expect(res.headers['cache-control']).toBe('no-store');

    const [mail] = mailsTo(email);
    expect(mail!.subject).toBe('Join Cafe A on Restaurant OS');
    expect(mail!.text).toContain('Rahim');
    expect(mail!.text).toContain('a waiter');
    expect(mail!.text).toContain(`http://${slugA}.localhost:3000/accept-invite#token=`);
    const token = tokenFrom(mail!);
    expect(token.length).toBeGreaterThanOrEqual(43); // 256 bits

    expect(res.payload).not.toContain(token); // the owner never sees it either
    const list = await call(slugA, 'GET', '/staff/invites', { token: ownerA.token });
    expect(list.payload).not.toContain(token);
    expect(list.payload).not.toMatch(/token/i);

    const row = await inviteRow(body.invite.id);
    expect(row.tokenHash).toBe(sha(token));
    expect(row.tokenHash).not.toBe(token);
    const hours = (row.expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(47.9);
    expect(hours).toBeLessThanOrEqual(48);
  });

  it('refuses an owner role, a bad email, a missing name; ignores fields it should not read', async () => {
    const ok = { name: 'Valid', email: freshEmail(), role: 'WAITER' };
    for (const body of [
      { ...ok, role: 'OWNER' },
      { ...ok, email: 'nope' },
      { ...ok, name: ' ' },
    ]) {
      const r = await invite(body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
      expect(r.json().error.code).toBe('VALIDATION_FAILED');
    }
    const sneaky = await invite({ ...ok, tenantId: tenantB, acceptedAt: new Date().toISOString() });
    expect(sneaky.statusCode).toBe(201);
    const row = await inviteRow(sneaky.json().invite.id);
    expect(row.tenantId).toBe(tenantA);
    expect(row.acceptedAt).toBeNull();
  });

  it('refuses an email that already belongs to a staff member', async () => {
    const existing = await mkStaff(tenantA, 'WAITER', 'existing');
    const r = await invite({ name: 'Dup', email: existing.email, role: 'WAITER' });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe('STAFF_EMAIL_TAKEN');
    expect(mailsTo(existing.email)).toHaveLength(0);
  });

  it('a second invitation to the same email replaces the first: the old link dies', async () => {
    const email = freshEmail('again');
    await invite({ name: 'Again', email, role: 'WAITER' });
    const first = lastToken(email);
    await invite({ name: 'Again', email, role: 'KITCHEN' });
    const second = lastToken(email);

    expect((await accept(first)).statusCode).toBe(400);
    const list = (await call(slugA, 'GET', '/staff/invites', { token: ownerA.token })).json() as Array<{
      email: string;
    }>;
    expect(list.filter((i) => i.email === email)).toHaveLength(1);
    const ok = await accept(second);
    expect(ok.statusCode).toBe(201);
    expect(ok.json().staff.role).toBe('KITCHEN'); // the newer invitation's role
  });

  it('if the mail server is down the invitation is still saved, and resend works once it is back', async () => {
    const email = freshEmail('flaky');
    const real = mailbox.send.bind(mailbox);
    mailbox.send = async () => {
      throw new Error('smtp down');
    };
    let created;
    try {
      created = await invite({ name: 'Flaky', email, role: 'WAITER' });
    } finally {
      mailbox.send = real;
    }
    expect(created.statusCode).toBe(201);
    expect(created.json().emailSent).toBe(false);
    expect(mailsTo(email)).toHaveLength(0);

    const id = created.json().invite.id as string;
    const again = await call(slugA, 'POST', `/staff/invites/${id}/resend`, { token: ownerA.token });
    expect(again.statusCode).toBe(200);
    expect(again.json().emailSent).toBe(true);
    expect((await accept(lastToken(email))).statusCode).toBe(201);
  });
});

describe('accepting an invitation', () => {
  it('creates the staff member with the password they chose, once, and they can sign in', async () => {
    const email = freshEmail('join');
    await invite({ name: 'Join', email, role: 'KITCHEN' });
    const token = lastToken(email);

    const res = await accept(token, 'My-Own-Password-1');
    expect(res.statusCode).toBe(201);
    expect(res.json().staff).toMatchObject({ name: 'Join', email, role: 'KITCHEN' });
    expect(res.payload).not.toMatch(/hash|token/i);

    const session = await login(slugA, email, 'My-Own-Password-1');
    expect(session.statusCode).toBe(200);
    expect(session.json().user.role).toBe('KITCHEN');
    const [row] = await admin.db.select().from(staff).where(eq(staff.email, email));
    expect(row!.tenantId).toBe(tenantA);
    expect(row!.passwordHash).toMatch(/^\$argon2id\$/);

    const again = await accept(token, 'Another-Password-1');
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe('INVITE_INVALID');
    expect((await call(slugA, 'GET', '/staff/invites', { token: ownerA.token })).payload).not.toContain(
      email,
    );

    const log = await admin.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.targetId, row!.id), eq(auditLogs.action, 'staff.invite_accepted')));
    expect(log).toHaveLength(1);
    expect(log[0]!.actorId).toBe(row!.id);
  });

  it('two people clicking at the same moment: exactly one wins', async () => {
    const email = freshEmail('race');
    await invite({ name: 'Race', email, role: 'WAITER' });
    const token = lastToken(email);
    const results = await Promise.all([
      accept(token, 'First-Password-1'),
      accept(token, 'Second-Password-1'),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 400]);
    const rows = await admin.db.select().from(staff).where(eq(staff.email, email));
    expect(rows).toHaveLength(1);
  });

  it("a link only works on its own restaurant's address, and a wrong try does not burn it", async () => {
    const email = freshEmail('wrongtenant');
    await invite({ name: 'W', email, role: 'WAITER' });
    const token = lastToken(email);
    expect((await accept(token, 'Chosen-Pass-123', slugB)).statusCode).toBe(400);
    expect((await accept(token)).statusCode).toBe(201);
  });

  it('rejects junk, a too-short password and a malformed token, without using the invitation up', async () => {
    const email = freshEmail('picky');
    await invite({ name: 'Picky', email, role: 'WAITER' });
    const token = lastToken(email);
    expect((await accept(randomBytes(32).toString('base64url'))).statusCode).toBe(400);
    expect((await accept('short')).json().error.code).toBe('VALIDATION_FAILED');
    expect((await accept(token, 'short')).json().error.code).toBe('VALIDATION_FAILED');
    expect((await accept(token)).statusCode).toBe(201); // still good
  });

  it('refuses an expired invitation; "resend" revives it with a new link', async () => {
    const email = freshEmail('late');
    const created = await invite({ name: 'Late', email, role: 'WAITER' });
    const id = created.json().invite.id as string;
    const old = lastToken(email);
    await admin.db
      .update(staffInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(staffInvites.id, id));

    expect((await accept(old)).statusCode).toBe(400);
    const list = (await call(slugA, 'GET', '/staff/invites', { token: ownerA.token })).json() as Array<{
      id: string;
      expired: boolean;
    }>;
    expect(list.find((i) => i.id === id)!.expired).toBe(true);

    await call(slugA, 'POST', `/staff/invites/${id}/resend`, { token: ownerA.token });
    expect((await accept(old)).statusCode).toBe(400); // the old link stays dead
    expect((await accept(lastToken(email))).statusCode).toBe(201);
  });

  it('if the email was registered by hand meanwhile: 409, and the invitation is not used up', async () => {
    const email = freshEmail('beaten');
    const created = await invite({ name: 'Beaten', email, role: 'WAITER' });
    const token = lastToken(email);
    await admin.db
      .insert(staff)
      .values({ tenantId: tenantA, email, name: 'By hand', role: 'WAITER', passwordHash: hash });

    const r = await accept(token);
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe('STAFF_EMAIL_TAKEN');
    expect((await inviteRow(created.json().invite.id)).acceptedAt).toBeNull();
  });
});

describe('managing invitations', () => {
  it('resend gives a new link and kills the old one; revoke kills it for good', async () => {
    const email = freshEmail('manage');
    const created = await invite({ name: 'Manage', email, role: 'WAITER' });
    const id = created.json().invite.id as string;
    const first = lastToken(email);

    const re = await call(slugA, 'POST', `/staff/invites/${id}/resend`, { token: ownerA.token });
    expect(re.statusCode).toBe(200);
    expect(mailsTo(email)).toHaveLength(2);
    const second = lastToken(email);
    expect(second).not.toBe(first);
    expect((await accept(first)).statusCode).toBe(400);

    expect((await call(slugA, 'DELETE', `/staff/invites/${id}`, { token: ownerA.token })).statusCode).toBe(
      204,
    );
    expect((await accept(second)).statusCode).toBe(400);
    expect((await call(slugA, 'DELETE', `/staff/invites/${id}`, { token: ownerA.token })).statusCode).toBe(
      404,
    );
    expect(
      (await call(slugA, 'POST', `/staff/invites/${id}/resend`, { token: ownerA.token })).statusCode,
    ).toBe(404);
    expect((await call(slugA, 'GET', '/staff/invites', { token: ownerA.token })).payload).not.toContain(id);
  });

  it("another restaurant's owner cannot see, resend or revoke it", async () => {
    const email = freshEmail('theirs');
    const created = await invite({ name: 'Theirs', email, role: 'WAITER' });
    const id = created.json().invite.id as string;

    const list = await call(slugB, 'GET', '/staff/invites', { token: ownerB.token });
    expect(list.payload).not.toContain(id);
    expect(
      (await call(slugB, 'POST', `/staff/invites/${id}/resend`, { token: ownerB.token })).statusCode,
    ).toBe(404);
    expect((await call(slugB, 'DELETE', `/staff/invites/${id}`, { token: ownerB.token })).statusCode).toBe(
      404,
    );
    expect((await accept(lastToken(email))).statusCode).toBe(201); // untouched, still works for its own restaurant
  });

  it('writes to the audit log, without the email address or the token', async () => {
    const email = freshEmail('audited');
    const created = await invite({ name: 'Audited', email, role: 'WAITER' });
    const id = created.json().invite.id as string;
    const token = lastToken(email);
    await call(slugA, 'POST', `/staff/invites/${id}/resend`, { token: ownerA.token });
    await call(slugA, 'DELETE', `/staff/invites/${id}`, { token: ownerA.token });

    const res = await call(slugA, 'GET', '/audit-logs?limit=100', { token: ownerA.token });
    const mine = (res.json().items as Array<Record<string, unknown>>).filter((i) => i.targetId === id);
    expect(mine.map((i) => i.action)).toEqual(['staff.invite_revoke', 'staff.invite_resend', 'staff.invite']);
    expect(res.payload).not.toContain(email);
    expect(res.payload).not.toContain(token);
  });
});

describe('the database', () => {
  it('keeps invitations per restaurant, refuses owner invites and a second open invite for one email', async () => {
    const a = await invite({ name: 'Row', email: freshEmail('row'), role: 'WAITER' });
    const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(appDb.db, tenantA, fn);

    const seen = await inA((tx) => tx.execute(sql`select tenant_id from staff_invites`));
    expect(seen.rows.length).toBeGreaterThan(0);
    expect(seen.rows.every((r) => (r as { tenant_id: string }).tenant_id === tenantA)).toBe(true);
    expect(
      await pgCode(
        inA((tx) =>
          tx.execute(
            sql`insert into staff_invites (tenant_id, email, name, role, token_hash, expires_at) values (${tenantB}, 'x@it.test', 'X', 'WAITER', 'h', now())`,
          ),
        ),
      ),
    ).toBe('42501');

    const open = await inviteRow(a.json().invite.id);
    const insert = (role: Role, email: string, token: string) =>
      admin.db
        .insert(staffInvites)
        .values({ tenantId: tenantA, email, name: 'N', role, tokenHash: token, expiresAt: new Date() });
    expect(await pgCode(insert('OWNER', freshEmail(), sha('o')))).toBe('23514');
    expect(await pgCode(insert('WAITER', open.email, sha('dup')))).toBe('23505');
  });
});

describe('sending too many', () => {
  it('stops at 30 emails an hour for one restaurant', async () => {
    const before =
      (await auditCount(tenantB, 'staff.invite')) + (await auditCount(tenantB, 'staff.invite_resend'));
    const statuses: number[] = [];
    for (let i = 0; i < 33 - before; i++) {
      statuses.push(
        (await invite({ name: 'Bulk', email: freshEmail('bulk'), role: 'WAITER' }, ownerB.token, slugB))
          .statusCode,
      );
    }
    expect(statuses.filter((s) => s === 201)).toHaveLength(30 - before);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    const blocked = await invite({ name: 'More', email: freshEmail(), role: 'WAITER' }, ownerB.token, slugB);
    expect(blocked.json().error.code).toBe('INVITE_RATE_LIMITED');
    // The other restaurant is not affected.
    expect((await invite({ name: 'Fine', email: freshEmail(), role: 'WAITER' })).statusCode).toBe(201);
  });
});
