import { config } from 'dotenv';
import { resolve } from 'node:path';
import { defineConfig } from 'drizzle-kit';

// Load the repo-root .env no matter where the command is run from.
config({ path: resolve(__dirname, '../../.env') });

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  dbCredentials: {
    // Migrations always run as the owner role, never as the app role.
    url: process.env.DATABASE_MIGRATE_URL ?? 'postgres://ros_admin:ros_admin_password@localhost:5432/ros',
  },
  strict: true,
  verbose: true,
});
