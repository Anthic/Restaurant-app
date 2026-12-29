import { Injectable } from '@nestjs/common';
import { and, eq, isNull, refreshTokens, sql, staff, type Tx } from '@ros/db';
import type { z } from 'zod';
import { AuditService, type RequestInfo } from '../audit/audit.service';
import { PasswordService } from '../auth/password.service';
import { generatePin, isWeakPin, roleUsesPin } from '../auth/pin.policy';
import { DbService } from '../db/db.service';
import type { TenantContext } from '../tenancy/tenancy';
import { StaffErrors } from './staff.errors';
import type { createStaffDto, resetPasswordDto, setPinDto, updateStaffDto } from './staff.dto';
import { generatePassword } from './temp-password';

/** The only columns that ever leave the API. No password_hash, pin_hash, totp secret. */
const view = {
  id: staff.id,
  name: staff.name,
  email: staff.email,
  role: staff.role,
  isActive: staff.isActive,
  totpEnabled: staff.totpEnabled,
  lockedUntil: staff.lockedUntil,
  hasPin: sql<boolean>`${staff.pinHash} is not null`,
  createdAt: staff.createdAt,
};

/** Drizzle wraps the real pg error in `.cause`. */
function isEmailTaken(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
    const e = cur as { code?: string; constraint?: string; cause?: unknown };
    if (e.code === '23505' && e.constraint === 'staff_tenant_email_uq') return true;
    cur = e.cause;
  }
  return false;
}

@Injectable()
export class StaffService {
  constructor(
    private readonly db: DbService,
    private readonly passwords: PasswordService,
    private readonly audit: AuditService,
  ) {}

  list(t: TenantContext) {
    return this.db.forTenant(t.tenantId, (tx) => tx.select(view).from(staff).orderBy(staff.name));
  }

  async create(t: TenantContext, actorId: string, req: RequestInfo, dto: z.infer<typeof createStaffDto>) {
    const generated = dto.password === undefined;
    const password = dto.password ?? generatePassword();
    const passwordHash = await this.passwords.hash(password); // slow on purpose: do it before holding a connection

    try {
      const member = await this.db.forTenant(t.tenantId, async (tx) => {
        const [row] = await tx
          .insert(staff)
          // tenantId comes from the sub-domain, never from the body.
          .values({ tenantId: t.tenantId, email: dto.email, name: dto.name, role: dto.role, passwordHash })
          .returning(view);
        await this.audit.record(tx, t.tenantId, actorId, req, {
          action: 'staff.create',
          targetType: 'staff',
          targetId: row!.id,
          metadata: { role: dto.role, passwordGenerated: generated },
        });
        return row!;
      });
      return { staff: member, ...(generated ? { temporaryPassword: password } : {}) };
    } catch (e) {
      if (isEmailTaken(e)) throw StaffErrors.emailTaken();
      throw e;
    }
  }

  async update(
    t: TenantContext,
    actorId: string,
    req: RequestInfo,
    id: string,
    dto: z.infer<typeof updateStaffDto>,
  ) {
    return this.db.forTenant(t.tenantId, async (tx) => {
      const cur = await this.lockTarget(tx, id);

      const set: Partial<typeof staff.$inferInsert> = {};
      const meta: Record<string, unknown> = {};
      if (dto.name !== undefined && dto.name !== cur.name) {
        set.name = dto.name;
        meta.renamed = true; // not the names themselves: keep personal data out of the log
      }
      if (dto.role !== undefined && dto.role !== cur.role) {
        set.role = dto.role;
        meta.role = { from: cur.role, to: dto.role };
      }
      if (dto.isActive !== undefined && dto.isActive !== cur.isActive) {
        set.isActive = dto.isActive;
        meta.isActive = { from: cur.isActive, to: dto.isActive };
      }
      if (Object.keys(set).length === 0) return this.viewOf(tx, id); // nothing changed: no write, no log noise

      await tx.update(staff).set(set).where(eq(staff.id, id));
      if (set.isActive === false) await this.revokeSessions(tx, id);

      await this.audit.record(tx, t.tenantId, actorId, req, {
        action:
          set.isActive === false
            ? 'staff.deactivate'
            : set.isActive === true
              ? 'staff.reactivate'
              : 'staff.update',
        targetType: 'staff',
        targetId: id,
        metadata: meta,
      });
      return this.viewOf(tx, id);
    });
  }

  async resetPassword(
    t: TenantContext,
    actorId: string,
    req: RequestInfo,
    id: string,
    dto: z.infer<typeof resetPasswordDto>,
  ) {
    const generated = dto.password === undefined;
    const password = dto.password ?? generatePassword();
    const passwordHash = await this.passwords.hash(password);

    await this.db.forTenant(t.tenantId, async (tx) => {
      await this.lockTarget(tx, id);
      // Also clears a lockout: "I locked myself out" is the usual reason for a reset.
      await tx
        .update(staff)
        .set({ passwordHash, failedLoginCount: 0, lockedUntil: null })
        .where(eq(staff.id, id));
      await this.revokeSessions(tx, id); // whoever knew the old password is signed out everywhere
      await this.audit.record(tx, t.tenantId, actorId, req, {
        action: 'staff.password_reset',
        targetType: 'staff',
        targetId: id,
        metadata: { passwordGenerated: generated },
      });
    });
    return generated ? { temporaryPassword: password } : {};
  }

  /** Owner sets/resets a floor member's PIN. Leave it out and the server picks one, shown once. */
  async setPin(
    t: TenantContext,
    actorId: string,
    req: RequestInfo,
    id: string,
    dto: z.infer<typeof setPinDto>,
  ) {
    const generated = dto.pin === undefined;
    const pin = dto.pin ?? generatePin();
    if (isWeakPin(pin)) throw StaffErrors.pinTooWeak();
    const pinHash = await this.passwords.hash(pin);

    await this.db.forTenant(t.tenantId, async (tx) => {
      const cur = await this.lockTarget(tx, id);
      if (!roleUsesPin(cur.role)) throw StaffErrors.pinNotForRole();
      await tx.update(staff).set({ pinHash, failedLoginCount: 0, lockedUntil: null }).where(eq(staff.id, id));
      await this.revokeSessions(tx, id); // a changed PIN signs the person out everywhere
      await this.audit.record(tx, t.tenantId, actorId, req, {
        action: 'staff.pin_set',
        targetType: 'staff',
        targetId: id,
        metadata: { generated },
      });
    });
    return generated ? { pin } : {};
  }

  // ---------- internals ----------

  /** Row-locks the target so two owners editing at once cannot overwrite each other. Owners are untouchable here. */
  private async lockTarget(tx: Tx, id: string) {
    // RLS means a staff id from another restaurant simply is not found.
    const [cur] = await tx.select().from(staff).where(eq(staff.id, id)).for('update').limit(1);
    if (!cur) throw StaffErrors.notFound();
    if (cur.role === 'OWNER') throw StaffErrors.ownerProtected();
    return cur;
  }

  private async viewOf(tx: Tx, id: string) {
    const [row] = await tx.select(view).from(staff).where(eq(staff.id, id)).limit(1);
    return row!;
  }

  private async revokeSessions(tx: Tx, staffId: string) {
    await tx
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.staffId, staffId), isNull(refreshTokens.revokedAt)));
  }
}
