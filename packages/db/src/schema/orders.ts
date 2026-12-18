import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { orderStatus, paymentStatus, ticketStatus } from './enums';
import { createdAt, id, updatedAt } from './columns';
import { tenants } from './platform';
import { branches, diningTables, menuItems, stations, tableSessions } from './restaurant';

const tenantCol = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

export const orders = pgTable(
  'orders',
  {
    id: id(),
    tenantId: tenantCol(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id, { onDelete: 'restrict' }),
    tableId: uuid('table_id')
      .notNull()
      .references(() => diningTables.id, { onDelete: 'restrict' }),
    tableSessionId: uuid('table_session_id')
      .notNull()
      .references(() => tableSessions.id, { onDelete: 'restrict' }),
    status: orderStatus('status').notNull().default('PENDING'),
    paymentStatus: paymentStatus('payment_status').notNull().default('UNPAID'),
    subtotalMinor: integer('subtotal_minor').notNull(),
    taxMinor: integer('tax_minor').notNull().default(0),
    totalMinor: integer('total_minor').notNull(),
    note: text('note'),
    /** Optimistic locking: every status change does UPDATE ... WHERE id = ? AND version = ? */
    version: integer('version').notNull().default(1),
    /** Same key from the same tenant means the same order. A double tap cannot create two. */
    idempotencyKey: uuid('idempotency_key').notNull(),
    placedAt: timestamp('placed_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('orders_tenant_idem_uq').on(t.tenantId, t.idempotencyKey),
    // Live Orders / KDS / Floor screens: tiny partial index, only the rows still in play.
    index('orders_active_idx')
      .on(t.tenantId, t.branchId, t.placedAt)
      .where(sql`${t.status} IN ('PENDING','ACCEPTED','IN_PROGRESS','READY','SERVED')`),
    // History / reports / keyset pagination.
    index('orders_history_idx').on(t.tenantId, t.branchId, t.status, t.placedAt),
    index('orders_table_session_idx').on(t.tableSessionId),
    index('orders_table_idx').on(t.tableId),
    index('orders_branch_idx').on(t.branchId),
    check(
      'orders_money_nonneg',
      sql`${t.subtotalMinor} >= 0 AND ${t.taxMinor} >= 0 AND ${t.totalMinor} >= 0`,
    ),
    check('orders_total_matches', sql`${t.totalMinor} = ${t.subtotalMinor} + ${t.taxMinor}`),
  ],
);

/** Name and price are SNAPSHOTS. Editing the menu later must never change an old order. */
export const orderItems = pgTable(
  'order_items',
  {
    id: id(),
    tenantId: tenantCol(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    menuItemId: uuid('menu_item_id').references(() => menuItems.id, { onDelete: 'set null' }),
    nameSnapshot: text('name_snapshot').notNull(),
    unitPriceMinor: integer('unit_price_minor').notNull(),
    qty: integer('qty').notNull(),
    options: jsonb('options')
      .$type<Array<{ id: string; name: string; priceMinor: number }>>()
      .notNull()
      .default([]),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [
    index('order_items_order_idx').on(t.orderId),
    index('order_items_tenant_idx').on(t.tenantId),
    index('order_items_menu_item_idx').on(t.menuItemId),
    check('order_items_qty_pos', sql`${t.qty} > 0`),
    check('order_items_price_nonneg', sql`${t.unitPriceMinor} >= 0`),
  ],
);

/** One ticket per (order, station). The KDS screen for a station reads only its own tickets. */
export const kitchenTickets = pgTable(
  'kitchen_tickets',
  {
    id: id(),
    tenantId: tenantCol(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    stationId: uuid('station_id')
      .notNull()
      .references(() => stations.id, { onDelete: 'restrict' }),
    status: ticketStatus('status').notNull().default('NEW'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('kitchen_tickets_order_station_uq').on(t.orderId, t.stationId),
    index('kitchen_tickets_station_idx').on(t.stationId, t.status, t.createdAt),
    index('kitchen_tickets_tenant_idx').on(t.tenantId),
  ],
);

/**
 * Transactional outbox + realtime log. Written in the SAME transaction as the change it describes.
 * `seq` is gapless per tenant, so a reconnecting screen asks "give me everything after seq N".
 */
export const events = pgTable(
  'events',
  {
    id: id(),
    tenantId: tenantCol(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    type: text('type').notNull(), // 'order.created', 'order.status_changed', ...
    aggregateId: uuid('aggregate_id').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('events_tenant_seq_uq').on(t.tenantId, t.seq),
    // Relay worker: "what has not been published yet?"
    index('events_unpublished_idx')
      .on(t.createdAt)
      .where(sql`${t.publishedAt} IS NULL`),
  ],
);
