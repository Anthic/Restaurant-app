import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id } from './columns';
import { tenants } from './platform';
import { staff } from './restaurant';

/** PENDING: enroll_code_hash set | ACTIVE: key_hash + enrolled_at set | REVOKED: revoked_at set. Only hashes are stored. */
export const devices = pgTable(
  'devices',
  {
    id: id(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    enrollCodeHash: text('enroll_code_hash'),
    enrollExpiresAt: timestamp('enroll_expires_at', { withTimezone: true }),
    keyHash: text('key_hash'),
    enrolledAt: timestamp('enrolled_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => staff.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('devices_key_uq').on(t.keyHash),
    uniqueIndex('devices_enroll_code_uq').on(t.tenantId, t.enrollCodeHash),
    index('devices_tenant_idx').on(t.tenantId),
    check('devices_key_matches_enrolled', sql`(${t.keyHash} is null) = (${t.enrolledAt} is null)`),
  ],
);
