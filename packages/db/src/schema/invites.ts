import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id } from './columns';
import { staffRole } from './enums';
import { tenants } from './platform';
import { staff } from './restaurant';

/**
 * "Join our restaurant" links. There is no staff row yet (a staff row must have a password), so the
 * pending invitation lives here until the person accepts and chooses their password.
 * We store only the sha256 of the token: the database alone is not enough to accept an invitation.
 */

export const staffInvites = pgTable(
  'staff_invites',
  {
    id: id(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    name: text('name').notNull(),
    role: staffRole('role').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    invitedBy: uuid('invited_by').references(() => staff.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('staff_invites_token_uq').on(t.tokenHash),
    // One open invitation per email per restaurant. A new one replaces the old (the service revokes it first).
    uniqueIndex('staff_invites_pending_uq')
      .on(t.tenantId, t.email)
      .where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null`),
    index('staff_invites_tenant_idx').on(t.tenantId),
    // Nobody becomes an owner by invitation.
    check('staff_invites_not_owner', sql`${t.role} <> 'OWNER'`),
  ],
);
