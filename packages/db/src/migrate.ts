import { config } from 'dotenv';
import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from './client';

config({ path: resolve(__dirname, '../../../.env') });

async function main() {
  const url = process.env.DATABASE_MIGRATE_URL;
  if (!url) throw new Error('DATABASE_MIGRATE_URL is not set (copy .env.example to .env)');

  const { db, pool } = createDb(url, { max: 1 });
  try {
    await migrate(db, { migrationsFolder: resolve(__dirname, '../migrations') });
    console.log('migrations applied');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
