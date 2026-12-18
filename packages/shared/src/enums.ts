// Single source of truth for fixed value sets.
// The database enums (packages/db) and the API validation both read from here,
// so a status can never exist in one place and not the other.

export const TENANT_STATUSES = ['TRIAL', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'CANCELLED'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

export const BILLING_INTERVALS = ['MONTH', 'YEAR'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export const STAFF_ROLES = ['OWNER', 'MANAGER', 'KITCHEN', 'WAITER'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const ORDER_STATUSES = [
  'PENDING',
  'ACCEPTED',
  'REJECTED',
  'CANCELLED',
  'IN_PROGRESS',
  'READY',
  'SERVED',
  'COMPLETED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ['UNPAID', 'PAID', 'REFUNDED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const TICKET_STATUSES = ['NEW', 'IN_PROGRESS', 'READY'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Orders the live screens care about. Used for a small partial index in the database. */
export const ACTIVE_ORDER_STATUSES = ['PENDING', 'ACCEPTED', 'IN_PROGRESS', 'READY', 'SERVED'] as const;

/** Allowed order status changes. Every transition in the API goes through canTransition(). */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PENDING: ['ACCEPTED', 'REJECTED', 'CANCELLED'],
  ACCEPTED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['READY'],
  READY: ['SERVED'],
  SERVED: ['COMPLETED'],
  REJECTED: [],
  CANCELLED: [],
  COMPLETED: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

/** Plan limits live in the plans table as JSON; this is their shape. */
export interface PlanLimits {
  branches?: number;
  stations?: number;
  staffSeats?: number;
  models3d?: number;
  aiSummariesPerMonth?: number;
}
