import { pgEnum } from 'drizzle-orm/pg-core';
import {
  BILLING_INTERVALS,
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  STAFF_ROLES,
  TENANT_STATUSES,
  TICKET_STATUSES,
} from '@ros/shared';

// Values come from @ros/shared so the API and the database can never disagree.
export const tenantStatus = pgEnum('tenant_status', TENANT_STATUSES);
export const billingInterval = pgEnum('billing_interval', BILLING_INTERVALS);
export const staffRole = pgEnum('staff_role', STAFF_ROLES);
export const orderStatus = pgEnum('order_status', ORDER_STATUSES);
export const paymentStatus = pgEnum('payment_status', PAYMENT_STATUSES);
export const ticketStatus = pgEnum('ticket_status', TICKET_STATUSES);
