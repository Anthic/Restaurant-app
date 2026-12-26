import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import {
  and,
  auditLogs,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  sql,
  staff,
  staffInvites,
  tenants,
  type Tx,
} from '@ros/db';
import type { z } from 'zod';
import { AuditService, type RequestInfo } from '../audit/audit.service';
import { sha256 } from '../auth/crypto.util';
import { PasswordService } from '../auth/password.service';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { DbService } from '../db/db.service';
import { inviteEmail } from '../mail/invite.email';
import { MAIL_TRANSPORT, type MailTransport } from '../mail/mail.transport';
import { StaffErrors } from '../staff/staff.errors';
import type { TenantContext } from '../tenancy/tenancy';
import type { acceptInviteDto, createInviteDto } from './invites.dto';
import { InviteErrors } from './invites.errors';

/** Each email is sent from the restaurant's own mail account, so one owner must not be able to spam with it. */
const MAX_PER_HOUR = 30;

/** What the owner sees. Never the token or its hash. */
const view = {
  id: staffInvites.id,
  email: staffInvites.email,
  name: staffInvites.name,
  role: staffInvites.role,
  expiresAt: staffInvites.expiresAt,
  createdAt: staffInvites.createdAt,
};

type Actor = { id: string; name: string };

@Injectable()
export class InviteService {
  private readonly log = new Logger(InviteService.name);

  constructor(
    private readonly db: DbService,
    private readonly passwords: PasswordService,
    private readonly audit: AuditService,
    @Inject(MAIL_TRANSPORT) private readonly mail: MailTransport,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async list(t: TenantContext) {
    const rows = await this.db.forTenant(t.tenantId, (tx) =>
      tx
        .select(view)
        .from(staffInvites)
        .where(and(isNull(staffInvites.acceptedAt), isNull(staffInvites.revokedAt)))
        .orderBy(desc(staffInvites.createdAt)),
    );
    return rows.map((r) => ({ ...r, expired: r.expiresAt <= new Date() }));
  }

  async create(t: TenantContext, actor: Actor, req: RequestInfo, dto: z.infer<typeof createInviteDto>) {
    const { token, hash } = newToken();
    const { invite, restaurant } = await this.db.forTenant(t.tenantId, async (tx) => {
      await this.assertUnderLimit(tx);
      const [taken] = await tx
        .select({ id: staff.id })
        .from(staff)
        .where(eq(staff.email, dto.email))
        .limit(1);
      if (taken) throw StaffErrors.emailTaken();

      // A new invitation replaces the old one for the same email, so the old link stops working.
      await tx
        .update(staffInvites)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(staffInvites.email, dto.email),
            isNull(staffInvites.acceptedAt),
            isNull(staffInvites.revokedAt),
          ),
        );
      const [row] = await tx
        .insert(staffInvites)
        .values({
          tenantId: t.tenantId,
          email: dto.email,
          name: dto.name,
          role: dto.role,
          tokenHash: hash,
          expiresAt: this.expiry(),
          invitedBy: actor.id,
        })
        .returning(view);
      await this.audit.record(tx, t.tenantId, actor.id, req, {
        action: 'staff.invite',
        targetType: 'staff_invite',
        targetId: row!.id,
        metadata: { role: dto.role }, // not the email: keep personal data out of the log
      });
      return { invite: row!, restaurant: await this.restaurantName(tx, t.tenantId) };
    });

    const emailSent = await this.deliver(t, actor, restaurant, invite, token);
    return { invite, emailSent };
  }

  /** New link, new expiry; the old link stops working. Also how an expired invitation is revived. */
  async resend(t: TenantContext, actor: Actor, req: RequestInfo, id: string) {
    const { token, hash } = newToken();
    const { invite, restaurant } = await this.db.forTenant(t.tenantId, async (tx) => {
      await this.assertUnderLimit(tx);
      const [cur] = await tx
        .select()
        .from(staffInvites)
        .where(and(eq(staffInvites.id, id), isNull(staffInvites.acceptedAt), isNull(staffInvites.revokedAt)))
        .for('update')
        .limit(1);
      if (!cur) throw InviteErrors.notFound();

      const [row] = await tx
        .update(staffInvites)
        .set({ tokenHash: hash, expiresAt: this.expiry() })
        .where(eq(staffInvites.id, id))
        .returning(view);
      await this.audit.record(tx, t.tenantId, actor.id, req, {
        action: 'staff.invite_resend',
        targetType: 'staff_invite',
        targetId: id,
      });
      return { invite: row!, restaurant: await this.restaurantName(tx, t.tenantId) };
    });

    const emailSent = await this.deliver(t, actor, restaurant, invite, token);
    return { invite, emailSent };
  }

  async revoke(t: TenantContext, actor: Actor, req: RequestInfo, id: string) {
    await this.db.forTenant(t.tenantId, async (tx) => {
      const done = await tx
        .update(staffInvites)
        .set({ revokedAt: new Date() })
        .where(and(eq(staffInvites.id, id), isNull(staffInvites.acceptedAt), isNull(staffInvites.revokedAt)))
        .returning({ id: staffInvites.id });
      if (done.length !== 1) throw InviteErrors.notFound();
      await this.audit.record(tx, t.tenantId, actor.id, req, {
        action: 'staff.invite_revoke',
        targetType: 'staff_invite',
        targetId: id,
      });
    });
  }

  /** Public (the person clicking the link is not signed in). The token is the proof; the sub-domain picks the restaurant. */
  async accept(t: TenantContext, req: RequestInfo, dto: z.infer<typeof acceptInviteDto>) {
    const tokenHash = sha256(dto.token);

    // Look first, cheaply. Hashing a password is expensive, so random junk tokens must not get that far.
    const open = await this.db.forTenant(t.tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(staffInvites)
        .where(eq(staffInvites.tokenHash, tokenHash))
        .limit(1);
      return row && !row.acceptedAt && !row.revokedAt && row.expiresAt > new Date() ? row : null;
    });
    if (!open) throw InviteErrors.invalid();

    const passwordHash = await this.passwords.hash(dto.password);
    try {
      return await this.db.forTenant(t.tenantId, async (tx) => {
        // The real gate: one atomic UPDATE, so two clicks at once cannot both win.
        const [claimed] = await tx
          .update(staffInvites)
          .set({ acceptedAt: new Date() })
          .where(
            and(
              eq(staffInvites.id, open.id),
              isNull(staffInvites.acceptedAt),
              isNull(staffInvites.revokedAt),
              gt(staffInvites.expiresAt, new Date()),
            ),
          )
          .returning();
        if (!claimed) throw InviteErrors.invalid();

        const [member] = await tx
          .insert(staff)
          .values({
            tenantId: claimed.tenantId,
            email: claimed.email,
            name: claimed.name,
            role: claimed.role,
            passwordHash,
          })
          .returning({ id: staff.id, name: staff.name, email: staff.email, role: staff.role });
        await this.audit.record(tx, t.tenantId, member!.id, req, {
          action: 'staff.invite_accepted',
          targetType: 'staff',
          targetId: member!.id,
          metadata: { role: claimed.role, inviteId: claimed.id },
        });
        return { staff: member! };
      });
    } catch (e) {
      // Someone created this email by hand while the invitation was open. Rolled back: the invitation is still pending.
      if (isEmailTaken(e)) throw StaffErrors.emailTaken();
      throw e;
    }
  }

  // ---------- internals ----------

  private expiry() {
    return new Date(Date.now() + this.env.INVITE_TTL_HOURS * 3_600_000);
  }

  /** Counted from the audit log, so every path that sends an email (invite, resend) is covered by one rule. */
  private async assertUnderLimit(tx: Tx) {
    const [r] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(auditLogs)
      .where(
        and(
          inArray(auditLogs.action, ['staff.invite', 'staff.invite_resend']),
          gt(auditLogs.createdAt, new Date(Date.now() - 3_600_000)),
        ),
      );
    if ((r?.n ?? 0) >= MAX_PER_HOUR) throw InviteErrors.tooMany();
  }

  private async restaurantName(tx: Tx, tenantId: string) {
    const [r] = await tx
      .select({ name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    return r?.name ?? 'your restaurant';
  }

  /**
   * Sent AFTER the database commit, never inside it: a slow mail server must not hold a connection, and an
   * email must not go out for something that then rolls back. If it fails the invitation still exists and
   * the owner can press "resend". Returns whether it went out.
   */
  private async deliver(
    t: TenantContext,
    actor: Actor,
    restaurant: string,
    invite: { email: string; name: string; role: string; expiresAt: Date },
    token: string,
  ): Promise<boolean> {
    const origin = this.env.WEB_URL_TEMPLATE.replace('{slug}', t.slug).replace(/\/+$/, '');
    // The token sits after "#": browsers never send that part to any server, so it stays out of access logs and Referer headers.
    const link = `${origin}/accept-invite#token=${token}`;
    try {
      await this.mail.send({
        to: invite.email,
        ...inviteEmail({
          name: invite.name,
          inviter: actor.name,
          restaurant,
          role: invite.role,
          link,
          expiresAt: invite.expiresAt,
        }),
      });
      return true;
    } catch (e) {
      const err = e as { code?: string; responseCode?: number; message?: string };
      this.log.error(
        `invite email failed tenant=${t.slug} code=${err.code ?? '-'} smtp=${err.responseCode ?? '-'}: ${String(err.message ?? '').slice(0, 200)}`,
      );
      return false;
    }
  }
}

/** 256 random bits. We keep only the hash, so a database leak cannot be turned into working links. */
function newToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: sha256(token) };
}

function isEmailTaken(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
    const e = cur as { code?: string; constraint?: string; cause?: unknown };
    if (e.code === '23505' && e.constraint === 'staff_tenant_email_uq') return true;
    cur = e.cause;
  }
  return false;
}
