import { bigint, index, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id } from './columns';
import { tenants } from './platform';
import { staff } from './restaurant';

/**
 * Who did what, when. Append-only: the app role may INSERT and SELECT but never UPDATE or DELETE
 * (see the REVOKE in the migration), so even a bug or a stolen API key cannot rewrite history.
 *
 * `metadata` holds small facts like { role: { from, to } }. NEVER put passwords, hashes or tokens in it.
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: id(),
    /** Strictly increasing, so the list endpoint can page exactly (timestamps can tie). */
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id').references(() => staff.id, { onDelete: 'set null' }),
    action: text('action').notNull(), // "staff.create", "staff.password_reset"...
    targetType: text('target_type'), // "staff"
    targetId: uuid('target_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    ip: text('ip'),
    requestId: text('request_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_logs_tenant_seq_idx').on(t.tenantId, t.seq),
    index('audit_logs_target_idx').on(t.targetId),
  ],
);
