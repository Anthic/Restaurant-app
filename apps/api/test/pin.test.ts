import { describe, expect, it } from 'vitest';
import { HttpException } from '@nestjs/common';
import type { Env } from '../src/config/env';
import { PIN_REGEX, generatePin, isWeakPin, roleUsesPin } from '../src/auth/pin.policy';
import { DeviceErrors } from '../src/devices/devices.errors';
import { AuthErrors } from '../src/auth/auth.errors';
import { LoginThrottleService } from '../src/throttle/login-throttle.service';
import { MemoryThrottleStore } from '../src/throttle/throttle.store';

describe('PIN rules', () => {
  it('only kitchen and waiter use PINs', () => {
    expect(roleUsesPin('KITCHEN')).toBe(true);
    expect(roleUsesPin('WAITER')).toBe(true);
    expect(roleUsesPin('MANAGER')).toBe(false);
    expect(roleUsesPin('OWNER')).toBe(false);
  });

  it('is exactly six digits', () => {
    for (const ok of ['000001', '482915']) expect(PIN_REGEX.test(ok)).toBe(true);
    for (const bad of ['12345', '1234567', '12345a', ' 123456', '1234 56', '']) {
      expect(PIN_REGEX.test(bad)).toBe(false);
    }
  });

  it('refuses the PINs everybody tries first', () => {
    for (const weak of [
      '000000',
      '111111',
      '999999',
      '123456',
      '234567',
      '654321',
      '987654',
      '121212',
      '123123',
      '112233',
      '445566',
    ]) {
      expect(isWeakPin(weak), weak).toBe(true);
    }
  });

  it('lets ordinary PINs through', () => {
    for (const ok of ['482915', '135792', '100200', '908172']) expect(isWeakPin(ok), ok).toBe(false);
  });

  it('generates six-digit PINs that are never weak', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      const p = generatePin();
      expect(p).toMatch(PIN_REGEX);
      expect(isWeakPin(p)).toBe(false);
      seen.add(p);
    }
    expect(seen.size).toBeGreaterThan(2900); // random, not a fixed list
  });
});

describe('what the per-address throttle counts', () => {
  const make = () =>
    new LoginThrottleService(new MemoryThrottleStore(), {
      LOGIN_FAIL_MAX: 3,
      LOGIN_FAIL_WINDOW_SEC: 60,
    } as Env);
  const fail = (e: Error) => () => Promise.reject(e);

  it('counts wrong setup codes: they are guesses', async () => {
    const t = make();
    for (let i = 0; i < 3; i++) await t.run('1.2.3.4', fail(DeviceErrors.enrollInvalid())).catch(() => {});
    await expect(t.run('1.2.3.4', async () => 'ok')).rejects.toBeInstanceOf(HttpException);
  });

  it('counts wrong PINs like wrong passwords', async () => {
    const t = make();
    for (let i = 0; i < 3; i++) await t.run('1.2.3.4', fail(AuthErrors.invalidCredentials())).catch(() => {});
    await expect(t.run('1.2.3.4', async () => 'ok')).rejects.toBeInstanceOf(HttpException);
  });

  it('does NOT count an unregistered or revoked tablet, or one retrying tablet would lock the whole restaurant out', async () => {
    const t = make();
    for (let i = 0; i < 20; i++) await t.run('1.2.3.4', fail(DeviceErrors.invalid())).catch(() => {});
    await expect(t.run('1.2.3.4', async () => 'ok')).resolves.toBe('ok');
  });
});
