import { sql } from 'drizzle-orm';
import { timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Primary key. Postgres 17 has no built-in uuidv7(), so we use gen_random_uuid() (v4).
 * If you want time-ordered ids (better index locality), generate UUIDv7 in the app
 * with the `uuidv7` npm package and pass it in; the column type does not change.
 */
export const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`);

export const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
