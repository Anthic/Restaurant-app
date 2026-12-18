import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { staffRole } from './enums';
import { createdAt, id, updatedAt } from './columns';
import { tenants } from './platform';

const tenantCol = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

export const branches = pgTable(
  'branches',
  {
    id: id(),
    tenantId: tenantCol(),
    name: text('name').notNull(),
    address: text('address'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('branches_tenant_idx').on(t.tenantId)],
);

/** Kitchen stations (Grill, Fryer, Bar...). Orders are split into one ticket per station. */
export const stations = pgTable(
  'stations',
  {
    id: id(),
    tenantId: tenantCol(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index('stations_tenant_idx').on(t.tenantId),
    uniqueIndex('stations_branch_name_uq').on(t.branchId, t.name),
  ],
);

/**
 * Staff belong to exactly one tenant, so RLS can cover them.
 * (A global "users" table could not be protected by RLS. See README, "Deviation from the doc".)
 */
export const staff = pgTable(
  'staff',
  {
    id: id(),
    tenantId: tenantCol(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    passwordHash: text('password_hash'), // argon2id, owners/managers
    pinHash: text('pin_hash'), // argon2id of the short PIN, floor staff
    role: staffRole('role').notNull(),
    stationId: uuid('station_id').references(() => stations.id, { onDelete: 'set null' }),
    isOnDuty: boolean('is_on_duty').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    // --- auth ---
    totpSecretEnc: text('totp_secret_enc'), // AES-GCM encrypted, never plain
    totpEnabled: boolean('totp_enabled').notNull().default(false),
    totpLastStep: bigint('totp_last_step', { mode: 'number' }), // blocks replay of a used code
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('staff_tenant_email_uq').on(t.tenantId, t.email),
    index('staff_station_idx').on(t.stationId),
    check('staff_has_credential', sql`${t.passwordHash} IS NOT NULL OR ${t.pinHash} IS NOT NULL`),
  ],
);

/** A physical table with a permanent QR/NFC token. The token is an unguessable random string. */
export const diningTables = pgTable(
  'dining_tables',
  {
    id: id(),
    tenantId: tenantCol(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id, { onDelete: 'cascade' }),
    label: text('label').notNull(), // "T12"
    token: text('token').notNull(), // printed in the QR/NFC URL
    seats: integer('seats'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('dining_tables_token_uq').on(t.token),
    uniqueIndex('dining_tables_branch_label_uq').on(t.branchId, t.label),
    index('dining_tables_tenant_idx').on(t.tenantId),
    check('dining_tables_token_len', sql`length(${t.token}) >= 16`),
  ],
);

/**
 * One row per "party at a table". The anonymous customer cookie points here.
 * Closed by staff (clear table) or by idle timeout.
 */
export const tableSessions = pgTable(
  'table_sessions',
  {
    id: id(),
    tenantId: tenantCol(),
    tableId: uuid('table_id')
      .notNull()
      .references(() => diningTables.id, { onDelete: 'cascade' }),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    index('table_sessions_tenant_idx').on(t.tenantId),
    // At most one open session per table. Finding "the open session" is a single index hit.
    uniqueIndex('table_sessions_one_open_per_table')
      .on(t.tableId)
      .where(sql`${t.closedAt} IS NULL`),
  ],
);

export const menuCategories = pgTable(
  'menu_categories',
  {
    id: id(),
    tenantId: tenantCol(),
    name: text('name').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index('menu_categories_tenant_idx').on(t.tenantId, t.sortOrder)],
);

export const menuItems = pgTable(
  'menu_items',
  {
    id: id(),
    tenantId: tenantCol(),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => menuCategories.id, { onDelete: 'restrict' }),
    stationId: uuid('station_id').references(() => stations.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    description: text('description'),
    priceMinor: integer('price_minor').notNull(), // integer minor units, never float
    isAvailable: boolean('is_available').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('menu_items_tenant_cat_idx').on(t.tenantId, t.categoryId, t.sortOrder),
    index('menu_items_station_idx').on(t.stationId),
    check('menu_items_price_nonneg', sql`${t.priceMinor} >= 0`),
  ],
);
