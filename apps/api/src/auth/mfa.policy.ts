import type { StaffRole } from '@ros/shared';

/** Owners get this long after their account is created to turn on 2FA, then login is blocked. */
export const MFA_GRACE_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * Business rule, in one place:
 *  - OWNER   : 2FA is required (they control money, staff and menu). 7-day grace, then blocked.
 *  - MANAGER : 2FA is recommended, never blocks.
 *  - KITCHEN / WAITER : no 2FA. Shared tablets, wet hands, rush hour. They will use PIN + a
 *    registered device (separate step), so a TOTP code would only push them to write passwords down.
 */
export type MfaState = 'ENABLED' | 'NOT_APPLICABLE' | 'RECOMMENDED' | 'GRACE' | 'BLOCKED';

export interface MfaSubject {
  role: StaffRole;
  totpEnabled: boolean;
  createdAt: Date;
}

/** Can this role use TOTP at all? (Setup endpoints return 403 for everyone else.) */
export const roleCanUse2fa = (role: StaffRole) => role === 'OWNER' || role === 'MANAGER';

export function mfaPolicy(u: MfaSubject, now = new Date()): { state: MfaState; deadline: Date | null } {
  // Already on: it is enforced at login whatever the role.
  if (u.totpEnabled) return { state: 'ENABLED', deadline: null };
  if (u.role === 'MANAGER') return { state: 'RECOMMENDED', deadline: null };
  if (u.role !== 'OWNER') return { state: 'NOT_APPLICABLE', deadline: null };

  const deadline = new Date(u.createdAt.getTime() + MFA_GRACE_DAYS * DAY_MS);
  return { state: now < deadline ? 'GRACE' : 'BLOCKED', deadline };
}
