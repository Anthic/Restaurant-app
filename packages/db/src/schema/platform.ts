import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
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
import type { PlanLimits } from '@ros/shared';
import { billingInterval, tenantStatus } from './enums';
import { createdAt, id, updatedAt } from './columns';

/**
 * GLOBAL table (no tenant_id, no RLS). Plans are data, not code:
 * limits = numbers, features = feature keys. `can(tenant, 'feature')` reads these.
 * The app role may only SELECT from this table (see the RLS migration).
 */
export const plans = pgTable(
  'plans',
  {
    id: id(),
    code: text('code').notNull(), // 'free', 'starter', 'pro'
    name: text('name').notNull(),
    priceMinor: integer('price_minor').notNull(), // minor units, e.g. cents
    currency: text('currency').notNull().default('USD'),
    interval: billingInterval('interval').notNull().default('MONTH'),
    limits: jsonb('limits').$type<PlanLimits>().notNull().default({}),
    features: text('features')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('plans_code_uq').on(t.code), check('plans_price_nonneg', sql`${t.priceMinor} >= 0`)],
);

/**
 * One row per restaurant business. This is the tenant.
 * RLS here: a request may only see its own tenant row (id = current tenant).
 */
export const tenants = pgTable(
  'tenants',
  {
    id: id(),
    slug: text('slug').notNull(), // acme -> acme.yourapp.com
    name: text('name').notNull(),
    status: tenantStatus('status').notNull().default('TRIAL'),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    currency: text('currency').notNull().default('USD'),
    timezone: text('timezone').notNull().default('UTC'),
    /** Branding, coupons, payment options. Free-form on purpose; validated by Zod in the API. */
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
    /** Counter for the gapless per-tenant event sequence. Bumped inside appendEvent(). */
    eventSeq: bigint('event_seq', { mode: 'number' }).notNull().default(0),
    trialEndsAt: timestamp('trial_ends_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('tenants_slug_uq').on(t.slug),
    index('tenants_plan_idx').on(t.planId),
    check('tenants_slug_format', sql`${t.slug} ~ '^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$'`),
  ],
);

/** Billing record per tenant (provider ids are filled by the billing integration later). */
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: id(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    status: tenantStatus('status').notNull().default('TRIAL'),
    providerCustomerId: text('provider_customer_id'),
    providerSubscriptionId: text('provider_subscription_id'),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('subscriptions_tenant_uq').on(t.tenantId),
    index('subscriptions_plan_idx').on(t.planId),
  ],
);
