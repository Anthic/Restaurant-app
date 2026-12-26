import { config } from 'dotenv';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { HttpException, UnauthorizedException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/config/env';
import { AuthErrors } from '../src/auth/auth.errors';
import { ipKey } from '../src/throttle/ip-key';
import { LoginThrottleService } from '../src/throttle/login-throttle.service';
import { MemoryThrottleStore, RedisThrottleStore, type ThrottleStore } from '../src/throttle/throttle.store';

config({ path: resolve(__dirname, '../../../.env') });

describe('ipKey', () => {
  it('leaves IPv4 alone and treats an IPv4-mapped IPv6 address as the same machine', () => {
    expect(ipKey('203.0.113.9')).toBe('203.0.113.9');
    expect(ipKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
  });
  it('counts a whole IPv6 /64 as one client, however the address is written', () => {
    const a = ipKey('2001:db8:abcd:12::1');
    expect(a).toBe('2001:0db8:abcd:0012::/64');
    expect(ipKey('2001:DB8:abcd:12:ffff:ffff:ffff:ffff')).toBe(a);
    expect(ipKey('2001:db8:abcd:13::1')).not.toBe(a); // a different /64 is a different client
    expect(ipKey('::1')).toBe('0000:0000:0000:0000::/64');
    expect(ipKey('fe80::1%eth0')).toBe('fe80:0000:0000:0000::/64');
  });
  it('never throws on rubbish', () => {
    expect(ipKey(undefined)).toBe('unknown');
    expect(ipKey('not an ip')).toBe('unknown');
  });
});

describe('MemoryThrottleStore', () => {
  it('counts within a window and starts a fresh one after it ends (the window does not slide)', async () => {
    let now = 1_000_000;
    const s = new MemoryThrottleStore(() => now);
    expect(await s.peek('k')).toEqual({ count: 0, ttlSec: 0 });
    expect(await s.hit('k', 60)).toEqual({ count: 1, ttlSec: 60 });
    now += 30_000;
    expect(await s.hit('k', 60)).toEqual({ count: 2, ttlSec: 30 }); // hitting again does NOT extend it
    expect((await s.peek('k')).count).toBe(2);
    now += 30_000;
    expect(await s.peek('k')).toEqual({ count: 0, ttlSec: 0 });
    expect(await s.hit('k', 60)).toEqual({ count: 1, ttlSec: 60 });
  });
  it('keeps keys apart', async () => {
    const s = new MemoryThrottleStore();
    await s.hit('a', 60);
    await s.hit('a', 60);
    expect((await s.peek('b')).count).toBe(0);
  });
});

function service(store: ThrottleStore, max = 3) {
  return new LoginThrottleService(store, { LOGIN_FAIL_MAX: max, LOGIN_FAIL_WINDOW_SEC: 900 } as Env);
}
const badPassword = () => Promise.reject(AuthErrors.invalidCredentials());
const ok = () => Promise.resolve('session');

describe('LoginThrottleService', () => {
  it('blocks an address after too many failures, with the time left', async () => {
    const t = service(new MemoryThrottleStore());
    for (let i = 0; i < 3; i++)
      await expect(t.run('1.2.3.4', badPassword)).rejects.toBeInstanceOf(UnauthorizedException);

    const err = await t.run('1.2.3.4', ok).catch((e) => e as HttpException);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect((err as HttpException).getResponse()).toMatchObject({ code: 'AUTH_TOO_MANY_ATTEMPTS' });
    expect(((err as HttpException).getResponse() as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
  });

  it('does not run the login at all once blocked (so it costs no password hashing)', async () => {
    const t = service(new MemoryThrottleStore(), 1);
    await t.run('1.2.3.4', badPassword).catch(() => undefined);
    let ran = false;
    await t.run('1.2.3.4', () => ((ran = true), ok())).catch(() => undefined);
    expect(ran).toBe(false);
  });

  it('only wrong credentials count: other errors and successes do not', async () => {
    const t = service(new MemoryThrottleStore(), 2);
    for (let i = 0; i < 5; i++) await t.run('1.2.3.4', ok);
    for (let i = 0; i < 5; i++)
      await t.run('1.2.3.4', () => Promise.reject(new Error('db down'))).catch(() => undefined);
    await expect(t.run('1.2.3.4', ok)).resolves.toBe('session'); // still allowed
  });

  it('a success does not reset the failure count', async () => {
    const t = service(new MemoryThrottleStore(), 2);
    await t.run('1.2.3.4', badPassword).catch(() => undefined);
    await t.run('1.2.3.4', ok);
    await t.run('1.2.3.4', badPassword).catch(() => undefined);
    await expect(t.run('1.2.3.4', ok)).rejects.toMatchObject({ status: 429 });
  });

  it('one address being blocked does not affect another', async () => {
    const t = service(new MemoryThrottleStore(), 1);
    await t.run('1.1.1.1', badPassword).catch(() => undefined);
    await expect(t.run('1.1.1.1', ok)).rejects.toMatchObject({ status: 429 });
    await expect(t.run('2.2.2.2', ok)).resolves.toBe('session');
  });

  it('fails OPEN when the store is down: sign-in keeps working', async () => {
    const down: ThrottleStore = {
      hit: () => Promise.reject(new Error('redis down')),
      peek: () => Promise.reject(new Error('redis down')),
    };
    const t = service(down);
    await expect(t.run('1.2.3.4', ok)).resolves.toBe('session');
    await expect(t.run('1.2.3.4', badPassword)).rejects.toBeInstanceOf(UnauthorizedException); // the real error, not the store's
  });
});

// Runs against a real Redis (docker compose up). Skipped only when none is configured.
const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL;
describe.skipIf(!REDIS_URL)('RedisThrottleStore (real Redis)', () => {
  const store = new RedisThrottleStore(REDIS_URL!);
  const p = `test-${randomBytes(4).toString('hex')}`;
  beforeAll(() => store.onModuleInit());
  afterAll(() => store.onModuleDestroy());

  it('counts atomically and expires', async () => {
    expect((await store.peek(`${p}:a`)).count).toBe(0);
    expect((await store.hit(`${p}:a`, 1)).count).toBe(1);
    expect((await store.hit(`${p}:a`, 1)).count).toBe(2);
    const seen = await store.peek(`${p}:a`);
    expect(seen.count).toBe(2);
    expect(seen.ttlSec).toBe(1);
    await new Promise((r) => setTimeout(r, 1200));
    expect((await store.peek(`${p}:a`)).count).toBe(0);
  });

  it('does not lose counts when many requests arrive at once', async () => {
    await Promise.all(Array.from({ length: 50 }, () => store.hit(`${p}:race`, 30)));
    expect((await store.peek(`${p}:race`)).count).toBe(50);
  });

  it('every key gets an expiry, so it can never live forever', async () => {
    const h = await store.hit(`${p}:ttl`, 30);
    expect(h.ttlSec).toBeGreaterThan(0);
    expect(h.ttlSec).toBeLessThanOrEqual(30);
  });
});
