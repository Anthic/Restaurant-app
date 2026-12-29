import { Injectable } from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';
import {
  and,
  asc,
  devices,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  refreshTokens,
  sql,
  staff,
} from '@ros/db';
import { AuditService, type RequestInfo } from '../audit/audit.service';
import { sha256 } from '../auth/crypto.util';
import { DbService } from '../db/db.service';
import type { TenantContext } from '../tenancy/tenancy';
import { DeviceErrors } from './devices.errors';

export const ENROLL_TTL_MIN = 15;
export const MAX_DEVICES = 50;
/** No 0/O/1/I/L: the code is read off a screen. 32 symbols x 10 = 50 bits. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
const pretty = (c: string) => `${c.slice(0, 5)}-${c.slice(5)}`;

/** No code hash, no key hash ever leaves. */
const view = {
  id: devices.id,
  label: devices.label,
  enrolledAt: devices.enrolledAt,
  lastSeenAt: devices.lastSeenAt,
  revokedAt: devices.revokedAt,
  enrollExpiresAt: devices.enrollExpiresAt,
  createdAt: devices.createdAt,
};
const status = (d: { revokedAt: Date | null; enrolledAt: Date | null; enrollExpiresAt: Date | null }) =>
  d.revokedAt
    ? 'REVOKED'
    : d.enrolledAt
      ? 'ACTIVE'
      : d.enrollExpiresAt && d.enrollExpiresAt > new Date()
        ? 'PENDING'
        : 'EXPIRED';

@Injectable()
export class DevicesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  async list(t: TenantContext) {
    const rows = await this.db.forTenant(t.tenantId, (tx) =>
      tx.select(view).from(devices).orderBy(asc(devices.createdAt)),
    );
    return rows.map((d) => ({ ...d, status: status(d) }));
  }

  async create(t: TenantContext, actorId: string, req: RequestInfo, label: string) {
    const code = newCode();
    const expiresAt = new Date(Date.now() + ENROLL_TTL_MIN * 60_000);
    const row = await this.db.forTenant(t.tenantId, async (tx) => {
      const [{ n } = { n: 0 }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(devices)
        .where(
          and(
            isNull(devices.revokedAt),
            or(isNotNull(devices.enrolledAt), gt(devices.enrollExpiresAt, new Date())),
          ),
        );
      if (n >= MAX_DEVICES) throw DeviceErrors.limit();

      const [d] = await tx
        .insert(devices)
        .values({
          tenantId: t.tenantId, // from the sub-domain, never from the body
          label,
          enrollCodeHash: sha256(code),
          enrollExpiresAt: expiresAt,
          createdBy: actorId,
        })
        .returning(view);
      await this.audit.record(tx, t.tenantId, actorId, req, {
        action: 'device.create',
        targetType: 'device',
        targetId: d!.id,
      });
      return d!;
    });
    return { device: { ...row, status: status(row) }, enrollCode: pretty(code), expiresAt };
  }

  /** Lost tablet? Revoking also ends every PIN session that started on it. */
  async revoke(t: TenantContext, actorId: string, req: RequestInfo, id: string) {
    await this.db.forTenant(t.tenantId, async (tx) => {
      const [d] = await tx
        .update(devices)
        .set({ revokedAt: new Date(), enrollCodeHash: null, enrollExpiresAt: null })
        .where(and(eq(devices.id, id), isNull(devices.revokedAt)))
        .returning({ id: devices.id });
      if (!d) throw DeviceErrors.notFound();
      await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(refreshTokens.deviceId, id), isNull(refreshTokens.revokedAt)));
      await this.audit.record(tx, t.tenantId, actorId, req, {
        action: 'device.revoke',
        targetType: 'device',
        targetId: id,
      });
    });
  }

  /** ONE atomic UPDATE: two tablets racing for the same code cannot both win. */
  async enroll(t: TenantContext, req: RequestInfo, code: string) {
    const key = randomBytes(32).toString('base64url');
    const out = await this.db.forTenant(t.tenantId, async (tx) => {
      const [d] = await tx
        .update(devices)
        .set({ keyHash: sha256(key), enrolledAt: new Date(), enrollCodeHash: null, enrollExpiresAt: null })
        .where(
          and(
            eq(devices.enrollCodeHash, sha256(code)),
            isNull(devices.enrolledAt),
            isNull(devices.revokedAt),
            gt(devices.enrollExpiresAt, new Date()),
          ),
        )
        .returning({ id: devices.id, label: devices.label });
      if (!d) return null;
      await this.audit.record(tx, t.tenantId, null, req, {
        action: 'device.enroll',
        targetType: 'device',
        targetId: d.id,
      });
      return d;
    });
    if (!out) throw DeviceErrors.enrollInvalid();
    return { deviceId: out.id, deviceKey: key, label: out.label };
  }

  async authenticate(t: TenantContext, creds: { id: string; key: string }) {
    const d = await this.db.forTenant(t.tenantId, async (tx) => {
      const [row] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(eq(devices.id, creds.id), eq(devices.keyHash, sha256(creds.key)), isNull(devices.revokedAt)),
        )
        .limit(1);
      return row;
    });
    if (!d) throw DeviceErrors.invalid();
    return d;
  }

  async touch(t: TenantContext, id: string) {
    await this.db.forTenant(t.tenantId, (tx) =>
      tx.update(devices).set({ lastSeenAt: new Date() }).where(eq(devices.id, id)),
    );
  }

  /** The "tap your name" list: only active floor staff who have a PIN. */
  floorStaff(t: TenantContext) {
    return this.db.forTenant(t.tenantId, (tx) =>
      tx
        .select({ id: staff.id, name: staff.name, role: staff.role })
        .from(staff)
        .where(
          and(eq(staff.isActive, true), isNotNull(staff.pinHash), inArray(staff.role, ['KITCHEN', 'WAITER'])),
        )
        .orderBy(asc(staff.name)),
    );
  }
}
