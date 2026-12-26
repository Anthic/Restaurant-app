import { Injectable } from '@nestjs/common';
import { auditLogs, desc, eq, lt, staff, type Tx } from '@ros/db';
import { DbService } from '../db/db.service';

/** Where a request came from. Stored with each entry, so "who" includes "from which address". */
export interface RequestInfo {
  ip?: string;
  requestId?: string;
}

export interface AuditEvent {
  action: string; // "staff.create"
  targetType?: string; // "staff"
  targetId?: string;
  /** Small facts only. NEVER a password, hash or token. */
  metadata?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  constructor(private readonly db: DbService) {}

  /**
   * Takes the caller's transaction on purpose: the change and its audit entry commit together or not at
   * all. There can never be a change nobody wrote down, or an entry for something that rolled back.
   */
  async record(tx: Tx, tenantId: string, actorId: string | null, req: RequestInfo, e: AuditEvent) {
    await tx.insert(auditLogs).values({
      tenantId,
      actorId,
      action: e.action,
      targetType: e.targetType ?? null,
      targetId: e.targetId ?? null,
      metadata: e.metadata ?? {},
      ip: req.ip ?? null,
      requestId: req.requestId ?? null,
    });
  }

  /** Newest first. `before` is the `seq` of the last entry you already have. */
  async list(tenantId: string, opts: { limit: number; before?: number }) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = await tx
        .select({
          seq: auditLogs.seq,
          action: auditLogs.action,
          actorId: auditLogs.actorId,
          actorName: staff.name,
          targetType: auditLogs.targetType,
          targetId: auditLogs.targetId,
          metadata: auditLogs.metadata,
          ip: auditLogs.ip,
          requestId: auditLogs.requestId,
          createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .leftJoin(staff, eq(staff.id, auditLogs.actorId))
        .where(opts.before === undefined ? undefined : lt(auditLogs.seq, opts.before))
        .orderBy(desc(auditLogs.seq))
        .limit(opts.limit + 1); // one extra row tells us whether there is another page

      const more = rows.length > opts.limit;
      const items = more ? rows.slice(0, opts.limit) : rows;
      return { items, nextBefore: more ? items[items.length - 1]!.seq : null };
    });
  }
}
