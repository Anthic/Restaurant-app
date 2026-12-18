import { z } from 'zod';

/**
 * What a customer may send when placing an order.
 * Prices, tax and totals are NEVER accepted from the client; the server calculates them.
 */
export const createOrderInput = z.object({
  idempotencyKey: z.uuid(),
  items: z
    .array(
      z.object({
        menuItemId: z.uuid(),
        qty: z.number().int().min(1).max(50),
        optionIds: z.array(z.string().min(1).max(64)).max(30).default([]),
        note: z.string().trim().max(200).optional(),
      }),
    )
    .min(1)
    .max(100),
  note: z.string().trim().max(500).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderInput>;
