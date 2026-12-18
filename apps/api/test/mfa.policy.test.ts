import { describe, expect, it } from 'vitest';
import { MFA_GRACE_DAYS, mfaPolicy, roleCanUse2fa } from '../src/auth/mfa.policy';

const DAY = 86_400_000;
const now = new Date('2026-06-15T12:00:00Z');
const created = (daysAgo: number) => new Date(now.getTime() - daysAgo * DAY);

describe('mfaPolicy', () => {
  it('owner without 2FA: grace for 7 days, then blocked', () => {
    expect(mfaPolicy({ role: 'OWNER', totpEnabled: false, createdAt: created(0) }, now).state).toBe('GRACE');
    expect(
      mfaPolicy({ role: 'OWNER', totpEnabled: false, createdAt: created(MFA_GRACE_DAYS - 0.01) }, now).state,
    ).toBe('GRACE');
    expect(
      mfaPolicy({ role: 'OWNER', totpEnabled: false, createdAt: created(MFA_GRACE_DAYS + 0.01) }, now).state,
    ).toBe('BLOCKED');
  });
  it('the grace deadline is created_at + 7 days', () => {
    const p = mfaPolicy({ role: 'OWNER', totpEnabled: false, createdAt: created(2) }, now);
    expect(p.deadline?.getTime()).toBe(created(2).getTime() + 7 * DAY);
  });
  it('owner with 2FA is never blocked, however old the account', () => {
    expect(mfaPolicy({ role: 'OWNER', totpEnabled: true, createdAt: created(900) }, now)).toEqual({
      state: 'ENABLED',
      deadline: null,
    });
  });
  it('manager is only ever "recommended", never blocked', () => {
    expect(mfaPolicy({ role: 'MANAGER', totpEnabled: false, createdAt: created(900) }, now).state).toBe(
      'RECOMMENDED',
    );
  });
  it('kitchen and waiter: not applicable, never blocked', () => {
    for (const role of ['KITCHEN', 'WAITER'] as const) {
      expect(mfaPolicy({ role, totpEnabled: false, createdAt: created(900) }, now).state).toBe(
        'NOT_APPLICABLE',
      );
    }
  });
  it('only owner and manager may use TOTP', () => {
    expect(roleCanUse2fa('OWNER')).toBe(true);
    expect(roleCanUse2fa('MANAGER')).toBe(true);
    expect(roleCanUse2fa('KITCHEN')).toBe(false);
    expect(roleCanUse2fa('WAITER')).toBe(false);
  });
});
