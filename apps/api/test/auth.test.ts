import { randomBytes } from 'node:crypto';
import { HttpException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { normalise } from '../src/common/all-exceptions.filter';
import type { Env } from '../src/config/env';
import { decrypt, encrypt, sha256 } from '../src/auth/crypto.util';
import { PasswordService } from '../src/auth/password.service';
import { TokenService } from '../src/auth/token.service';
import { normaliseCode, TotpService } from '../src/auth/totp.service';

const env = {
  JWT_ACCESS_SECRET: 'x'.repeat(40),
  AUTH_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
} as Env;
const claims = { staffId: 's1', tenantId: 't1', role: 'OWNER' as const };

describe('crypto', () => {
  const key = randomBytes(32);
  it('round-trips and uses a fresh iv each time', () => {
    const a = encrypt('JBSWY3DPEHPK3PXP', key);
    expect(decrypt(a, key)).toBe('JBSWY3DPEHPK3PXP');
    expect(encrypt('JBSWY3DPEHPK3PXP', key)).not.toBe(a);
  });
  it('detects tampering and a wrong key', () => {
    const [iv, tag, ct] = encrypt('secret', key).split('.');
    const flipped = Buffer.from(ct!, 'base64');
    flipped[0] = flipped[0]! ^ 1;
    expect(() => decrypt([iv, tag, flipped.toString('base64')].join('.'), key)).toThrow();
    expect(() => decrypt(encrypt('secret', key), randomBytes(32))).toThrow();
  });
  it('sha256 is stable', () => {
    expect(sha256('a')).toBe(sha256('a'));
    expect(sha256('a')).not.toBe(sha256('b'));
  });
});

describe('TokenService', () => {
  const tokens = new TokenService(env);

  it('verifies a good access token', async () => {
    expect(await tokens.verifyAccess(await tokens.signAccess(claims))).toEqual(claims);
  });
  it('an mfa token can NOT be used as an access token (and vice versa)', async () => {
    expect(await tokens.verifyAccess(await tokens.signMfa(claims))).toBeNull();
    expect(await tokens.verifyMfa(await tokens.signAccess(claims))).toBeNull();
  });
  it('rejects garbage, a wrong signature and alg:none', async () => {
    expect(await tokens.verifyAccess('nope')).toBeNull();
    const other = new TokenService({ ...env, JWT_ACCESS_SECRET: 'y'.repeat(40) });
    expect(await tokens.verifyAccess(await other.signAccess(claims))).toBeNull();
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${b64({ alg: 'none' })}.${b64({ sub: 's1', tid: 't1', purpose: 'access', iss: 'restaurant-os' })}.`;
    expect(await tokens.verifyAccess(none)).toBeNull();
  });
  it('refresh tokens are random and only the hash is derivable', () => {
    const a = tokens.newRefresh();
    expect(a.token).not.toBe(tokens.newRefresh().token);
    expect(a.hash).toBe(sha256(a.token));
    expect(a.hash).not.toContain(a.token);
  });
});

describe('TotpService', () => {
  const totp = new TotpService(env);

  it('normaliseCode strips spaces and dashes and lower-cases', () => {
    expect(normaliseCode(' 4A38-FF8B-210E-02F7 ')).toBe('4a38ff8b210e02f7');
    expect(normaliseCode('123 456')).toBe('123456');
  });
  it('recovery codes: 8 unique, 16 hex, hashed form matches normalised input', () => {
    const { plain, hashes } = totp.newRecoveryCodes();
    expect(new Set(plain).size).toBe(8);
    for (const [i, p] of plain.entries()) {
      expect(normaliseCode(p)).toMatch(/^[0-9a-f]{16}$/);
      expect(hashes[i]).toBe(sha256(normaliseCode(p)));
    }
  });
  it('seal / open round-trips and verify returns the time step', async () => {
    const secret = totp.newSecret();
    expect(totp.open(totp.seal(secret))).toBe(secret);
    const { authenticator } = await import('otplib');
    const step = totp.verify(authenticator.generate(secret), secret);
    expect(step).toBeGreaterThan(0);
    expect(totp.verify('abc', secret)).toBeNull();
  });
});

describe('PasswordService', () => {
  const pw = new PasswordService();

  it('verifies the right password, rejects the wrong one', async () => {
    const h = await pw.hash('Correct-Horse-9');
    expect(await pw.verify(h, 'Correct-Horse-9')).toBe(true);
    expect(await pw.verify(h, 'wrong')).toBe(false);
  });
  it('unknown user (no hash) is always false but still takes real work', async () => {
    const t = Date.now();
    expect(await pw.verify(null, 'anything')).toBe(false);
    expect(Date.now() - t).toBeGreaterThan(5); // a real argon2 verify ran
  });
  it('sheds load with 503 BUSY when the queue is full', async () => {
    const svc = new PasswordService();
    // 4 running + 50 queued = 54 accepted; the 55th must be refused.
    const jobs = Array.from({ length: 54 }, () => svc.hash('x'));
    await expect(svc.hash('x')).rejects.toBeInstanceOf(ServiceUnavailableException);
    await Promise.all(jobs); // and everything accepted still completes
  }, 60_000);
});

describe('error normalisation', () => {
  it('never echoes framework messages (e.g. "Cannot GET /<user input>")', () => {
    const e = normalise(new NotFoundException('Cannot GET /<script>alert(1)</script>'));
    expect(e.status).toBe(404);
    expect(e.message).toBe('Not found');
  });
  it('keeps messages we authored (they carry a code)', () => {
    const e = normalise(new HttpException({ code: 'X_FAIL', message: 'Nice message' }, 400));
    expect(e).toMatchObject({ code: 'X_FAIL', message: 'Nice message' });
  });
  it('unknown errors become a generic 500 with no detail', () => {
    const e = normalise(new Error('password=hunter2 leaked in this message'));
    expect(e).toMatchObject({ status: 500, code: 'INTERNAL', message: 'Something went wrong on our side' });
  });
  it('maps database failures', () => {
    const wrap = (code: string) =>
      Object.assign(new Error('Failed query: select ... params: a@b.com'), { cause: { code } });
    expect(normalise(wrap('ECONNREFUSED'))).toMatchObject({
      status: 503,
      code: 'DB_UNAVAILABLE',
      retryAfter: 5,
    });
    expect(normalise(wrap('57014'))).toMatchObject({ status: 503, code: 'DB_TIMEOUT' });
    expect(normalise(wrap('23505'))).toMatchObject({ status: 409 });
    // RLS refusal looks like "not found" to the client but is flagged for alerting in logs.
    expect(normalise(wrap('42501'))).toMatchObject({ status: 404, event: 'rls_violation' });
    expect(JSON.stringify(normalise(wrap('23505')))).not.toContain('a@b.com');
  });
  it('a pool timeout (no pg code) is "db unavailable"', () => {
    const e = normalise(new Error('timeout exceeded when trying to connect'));
    expect(e).toMatchObject({ status: 503, code: 'DB_UNAVAILABLE' });
  });
});
