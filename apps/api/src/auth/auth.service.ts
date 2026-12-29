import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { recoveryCodes, refreshTokens, staff, type Tx } from '@ros/db';
import { AuditService, type RequestInfo } from '../audit/audit.service';
import { DbService } from '../db/db.service';
import type { TenantContext } from '../tenancy/tenancy';
import { AuthErrors } from './auth.errors';
import { sha256 } from './crypto.util';
import { mfaPolicy, roleCanUse2fa } from './mfa.policy';
import { PasswordService } from './password.service';
import { roleUsesPin } from './pin.policy';
import { PIN_SESSION_HOURS, REFRESH_TTL_DAYS, TokenService } from './token.service';
import { normaliseCode, TotpService } from './totp.service';

type StaffRow = typeof staff.$inferSelect;
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

export interface Session {
  status: 'OK';
  accessToken: string;
  refreshToken: string;
  refreshTtlSec: number;
  user: { id: string; name: string; role: string; mfaSetupRequired: boolean; mfaDeadline: string | null };
}
export interface MfaRequired {
  status: 'MFA_REQUIRED';
  mfaToken: string;
}
/** Owner past the grace period: only the 2FA setup routes accept this token. */
export interface MfaSetupRequired {
  status: 'MFA_SETUP_REQUIRED';
  setupToken: string;
}

@Injectable()
export class AuthService {
  private readonly log = new Logger(AuthService.name);

  constructor(
    private readonly db: DbService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly totp: TotpService,
    private readonly audit: AuditService,
  ) {}

  // ---------- login ----------

  async login(
    t: TenantContext,
    email: string,
    password: string,
  ): Promise<Session | MfaRequired | MfaSetupRequired> {
    // NOTE: we RETURN from the transaction and throw AFTER it. A throw inside would roll
    // back the failed-attempt counter, and the lockout would never trigger.
    const r = await this.db.forTenant(t.tenantId, async (tx) => {
      const [u] = await tx.select().from(staff).where(eq(staff.email, email)).limit(1);
      const passwordOk = await this.passwords.verify(u?.passwordHash, password); // always runs

      // Once floor staff have a PIN, the password stops working: otherwise it would skip the registered device.
      const pinOnly = !!u && roleUsesPin(u.role) && !!u.pinHash;
      if (!u || !u.isActive || this.isLocked(u) || !passwordOk || pinOnly) {
        this.log.warn(`login_failed tenant=${t.slug} staff=${u?.id ?? 'unknown'}`);
        if (u && u.isActive && !this.isLocked(u) && !pinOnly && !passwordOk)
          await this.recordFailure(tx, u.id);
        return null;
      }
      // With 2FA on we must NOT reset the counter yet, or an attacker who knows the
      // password could guess 6-digit codes forever by logging in again.
      if (!u.totpEnabled) await this.clearFailures(tx, u.id);
      return u;
    });

    if (!r) throw AuthErrors.invalidCredentials();
    if (r.totpEnabled) {
      return { status: 'MFA_REQUIRED', mfaToken: await this.tokens.signMfa(this.claims(r)) };
    }
    if (mfaPolicy(r).state === 'BLOCKED') {
      return { status: 'MFA_SETUP_REQUIRED', setupToken: await this.tokens.signSetup(this.claims(r)) };
    }
    return this.issueSession(r);
  }

  /** Floor staff: PIN on a registered device (the controller already proved the device). */
  async pinLogin(t: TenantContext, deviceId: string, staffId: string, pin: string): Promise<Session> {
    const u = await this.db.forTenant(t.tenantId, async (tx) => {
      const [row] = await tx.select().from(staff).where(eq(staff.id, staffId)).limit(1);
      const pinOk = await this.passwords.verify(row?.pinHash, pin); // always runs: timing leaks nothing
      const eligible = !!row && row.isActive && roleUsesPin(row.role) && !!row.pinHash && !this.isLocked(row);
      if (!eligible || !pinOk) {
        this.log.warn(`pin_failed tenant=${t.slug} staff=${row?.id ?? 'unknown'}`);
        if (eligible) await this.recordFailure(tx, row!.id);
        return null;
      }
      await this.clearFailures(tx, row!.id);
      return row!;
    });
    if (!u) throw AuthErrors.invalidCredentials();
    return this.issueSession(u, deviceId);
  }

  async loginWith2fa(t: TenantContext, mfaToken: string, code: string): Promise<Session> {
    const claims = await this.tokens.verifyMfa(mfaToken);
    if (!claims || claims.tenantId !== t.tenantId) throw AuthErrors.invalidCredentials();

    const u = await this.db.forTenant(t.tenantId, async (tx) => {
      const [row] = await tx.select().from(staff).where(eq(staff.id, claims.staffId)).limit(1);
      if (!row || !row.isActive || !row.totpEnabled || this.isLocked(row)) return null;
      if (!(await this.checkSecondFactor(tx, row, code))) {
        this.log.warn(`mfa_failed tenant=${t.slug} staff=${row.id}`);
        await this.recordFailure(tx, row.id);
        return null;
      }
      await this.clearFailures(tx, row.id);
      return row;
    });

    if (!u) throw AuthErrors.invalidCredentials();
    return this.issueSession(u);
  }

  // ---------- refresh / logout ----------

  async refresh(t: TenantContext, presented: string | undefined): Promise<Session> {
    if (!presented) throw AuthErrors.refreshInvalid();
    const hash = sha256(presented);

    const out = await this.db.forTenant(t.tenantId, async (tx) => {
      const [row] = await tx.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, hash)).limit(1);
      if (!row) return null;

      // Reuse detection: an already-used token coming back means someone copied it.
      // Kill the whole family so both the thief and the real user must log in again.
      if (row.usedAt || row.revokedAt) {
        await tx
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshTokens.familyId, row.familyId), isNull(refreshTokens.revokedAt)));
        this.log.warn(`refresh_reuse tenant=${t.slug} staff=${row.staffId}`);
        return null;
      }
      if (row.expiresAt < new Date()) return null;

      // Atomic claim: if two requests race, only one UPDATE matches.
      const claimed = await tx
        .update(refreshTokens)
        .set({ usedAt: new Date() })
        .where(and(eq(refreshTokens.id, row.id), isNull(refreshTokens.usedAt)))
        .returning({ id: refreshTokens.id });
      if (claimed.length !== 1) return null;

      const [u] = await tx.select().from(staff).where(eq(staff.id, row.staffId)).limit(1);
      if (!u || !u.isActive) return null;

      const next = this.tokens.newRefresh();
      await this.storeRefresh(tx, u, row.familyId, next.hash, row.deviceId);
      return { u, refreshToken: next.token, deviceSession: row.deviceId !== null };
    });

    if (!out) throw AuthErrors.refreshInvalid();
    return this.sessionFor(out.u, out.refreshToken, out.deviceSession);
  }

  async logout(t: TenantContext, presented: string | undefined): Promise<void> {
    if (!presented) return;
    await this.db.forTenant(t.tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, sha256(presented)))
        .limit(1);
      if (!row) return;
      await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(refreshTokens.familyId, row.familyId), isNull(refreshTokens.revokedAt)));
    });
  }

  // ---------- 2FA management (caller is already logged in) ----------

  async setup2fa(t: TenantContext, staffId: string) {
    return this.db.forTenant(t.tenantId, async (tx) => {
      const [u] = await tx.select().from(staff).where(eq(staff.id, staffId)).limit(1);
      if (!u) throw AuthErrors.tokenInvalid();
      if (!roleCanUse2fa(u.role)) throw AuthErrors.twoFaNotForRole();
      if (u.totpEnabled) throw AuthErrors.twoFaAlreadyEnabled();

      const secret = this.totp.newSecret();
      // Stored, but NOT active until the user proves they can produce a code (enable2fa).
      await tx
        .update(staff)
        .set({ totpSecretEnc: this.totp.seal(secret) })
        .where(eq(staff.id, staffId));
      return this.totp.enrolment(secret, u.email);
    });
  }

  async enable2fa(t: TenantContext, staffId: string, code: string) {
    return this.db.forTenant(t.tenantId, async (tx) => {
      const [u] = await tx.select().from(staff).where(eq(staff.id, staffId)).limit(1);
      if (u && !roleCanUse2fa(u.role)) throw AuthErrors.twoFaNotForRole();
      if (!u || !u.totpSecretEnc || u.totpEnabled) throw AuthErrors.twoFaSetupRequired();

      const step = this.totp.verify(code, this.totp.open(u.totpSecretEnc));
      if (step === null) throw AuthErrors.twoFaCodeInvalid();

      const codes = this.totp.newRecoveryCodes();
      await tx.update(staff).set({ totpEnabled: true, totpLastStep: step }).where(eq(staff.id, staffId));
      await tx.delete(recoveryCodes).where(eq(recoveryCodes.staffId, staffId));
      await tx
        .insert(recoveryCodes)
        .values(codes.hashes.map((codeHash) => ({ tenantId: t.tenantId, staffId, codeHash })));
      return { recoveryCodes: codes.plain }; // shown ONCE; we only keep hashes
    });
  }

  async disable2fa(t: TenantContext, staffId: string, password: string, code: string) {
    const ok = await this.db.forTenant(t.tenantId, async (tx) => {
      const [u] = await tx.select().from(staff).where(eq(staff.id, staffId)).limit(1);
      if (!u || !u.totpEnabled || !u.totpSecretEnc || this.isLocked(u)) return false;

      // Re-authenticate: a stolen access token alone must not be able to turn 2FA off.
      const good =
        (await this.passwords.verify(u.passwordHash, password)) &&
        (await this.checkSecondFactor(tx, u, code));
      if (!good) {
        await this.recordFailure(tx, u.id);
        return false;
      }
      await tx
        .update(staff)
        .set({ totpEnabled: false, totpSecretEnc: null, totpLastStep: null })
        .where(eq(staff.id, staffId));
      await tx.delete(recoveryCodes).where(eq(recoveryCodes.staffId, staffId));
      await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(refreshTokens.staffId, staffId), isNull(refreshTokens.revokedAt)));
      return true;
    });
    if (!ok) throw AuthErrors.invalidCredentials();
  }

  // ---------- password (owner only, see the controller) ----------

  /**
   * The owner changes their OWN password. Staff cannot: the owner sets and resets theirs
   * (StaffService.resetPassword). Needs the current password, plus a 2FA code when 2FA is on, so a stolen
   * access token alone cannot take the account over.
   */
  async changePassword(
    t: TenantContext,
    staffId: string,
    req: RequestInfo,
    current: string,
    next: string,
    code: string | undefined,
  ) {
    const newHash = await this.passwords.hash(next);
    // Like disable2fa: RETURN from the transaction and throw after, or the failure count would roll back.
    const ok = await this.db.forTenant(t.tenantId, async (tx) => {
      const [u] = await tx.select().from(staff).where(eq(staff.id, staffId)).for('update').limit(1);
      if (!u || !u.isActive || this.isLocked(u)) return false;

      let good = await this.passwords.verify(u.passwordHash, current);
      if (good && u.totpEnabled) good = !!code && (await this.checkSecondFactor(tx, u, code));
      if (!good) {
        await this.recordFailure(tx, u.id);
        return false;
      }
      await tx
        .update(staff)
        .set({ passwordHash: newHash, failedLoginCount: 0, lockedUntil: null })
        .where(eq(staff.id, staffId));
      await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(refreshTokens.staffId, staffId), isNull(refreshTokens.revokedAt)));
      await this.audit.record(tx, t.tenantId, staffId, req, {
        action: 'auth.password_changed',
        targetType: 'staff',
        targetId: staffId,
      });
      return true;
    });
    if (!ok) throw AuthErrors.invalidCredentials();
  }

  // ---------- internals ----------

  /** 6-digit TOTP, or a single-use recovery code. Both use an atomic UPDATE so a code works exactly once. */
  private async checkSecondFactor(tx: Tx, u: StaffRow, input: string): Promise<boolean> {
    const code = normaliseCode(input);

    if (/^\d{6}$/.test(code)) {
      if (!u.totpSecretEnc) return false;
      const step = this.totp.verify(code, this.totp.open(u.totpSecretEnc));
      if (step === null) return false;
      // Only accept a step newer than the last one used: blocks replaying a sniffed code.
      const claimed = await tx
        .update(staff)
        .set({ totpLastStep: step })
        .where(and(eq(staff.id, u.id), or(isNull(staff.totpLastStep), lt(staff.totpLastStep, step))))
        .returning({ id: staff.id });
      return claimed.length === 1;
    }

    if (/^[0-9a-f]{16}$/.test(code)) {
      const used = await tx
        .update(recoveryCodes)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(recoveryCodes.staffId, u.id),
            eq(recoveryCodes.codeHash, sha256(code)),
            isNull(recoveryCodes.usedAt),
          ),
        )
        .returning({ id: recoveryCodes.id });
      return used.length === 1;
    }
    return false;
  }

  private isLocked(u: StaffRow) {
    return !!u.lockedUntil && u.lockedUntil > new Date();
  }

  /** Atomic in SQL (not read-then-write), so parallel guesses cannot dodge the counter. */
  private async recordFailure(tx: Tx, staffId: string) {
    await tx
      .update(staff)
      .set({
        failedLoginCount: sql`${staff.failedLoginCount} + 1`,
        lockedUntil: sql`case when ${staff.failedLoginCount} + 1 >= ${MAX_FAILS}::int
          then now() + make_interval(mins => ${LOCK_MINUTES}::int) else ${staff.lockedUntil} end`,
      })
      .where(eq(staff.id, staffId));
  }

  private async clearFailures(tx: Tx, staffId: string) {
    await tx.update(staff).set({ failedLoginCount: 0, lockedUntil: null }).where(eq(staff.id, staffId));
  }

  private claims(u: StaffRow) {
    return { staffId: u.id, tenantId: u.tenantId, role: u.role };
  }

  private async storeRefresh(
    tx: Tx,
    u: StaffRow,
    familyId: string,
    tokenHash: string,
    deviceId: string | null = null,
  ) {
    await tx.insert(refreshTokens).values({
      tenantId: u.tenantId,
      staffId: u.id,
      familyId,
      deviceId,
      tokenHash,
      expiresAt: new Date(Date.now() + this.refreshTtlSec(deviceId !== null) * 1000),
    });
  }

  /** A shared tablet should not stay signed in for two weeks: a PIN session lasts one shift. */
  private refreshTtlSec(deviceSession: boolean) {
    return deviceSession ? PIN_SESSION_HOURS * 3600 : REFRESH_TTL_DAYS * 86_400;
  }

  private async issueSession(u: StaffRow, deviceId: string | null = null): Promise<Session> {
    const fresh = this.tokens.newRefresh();
    await this.db.forTenant(u.tenantId, (tx) => this.storeRefresh(tx, u, randomUUID(), fresh.hash, deviceId));
    return this.sessionFor(u, fresh.token, deviceId !== null);
  }

  private async sessionFor(u: StaffRow, refreshToken: string, deviceSession = false): Promise<Session> {
    const mfa = mfaPolicy(u);
    return {
      status: 'OK',
      accessToken: await this.tokens.signAccess(this.claims(u)),
      refreshToken,
      refreshTtlSec: this.refreshTtlSec(deviceSession),
      user: {
        id: u.id,
        name: u.name,
        role: u.role,
        // The front end shows a setup banner / screen. For owners the server enforces it at login.
        mfaSetupRequired: mfa.state === 'GRACE' || mfa.state === 'RECOMMENDED',
        mfaDeadline: mfa.deadline?.toISOString() ?? null,
      },
    };
  }
}
