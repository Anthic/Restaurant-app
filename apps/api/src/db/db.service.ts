import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { createDb, withTenant, type Database, type DbHandle, type Tx } from '@ros/db';
import type { Env } from '../config/env';
import { ENV } from '../config/config.module';

@Injectable()
export class DbService implements OnApplicationShutdown {
  private readonly log = new Logger(DbService.name);
  private readonly handle: DbHandle;

  constructor(@Inject(ENV) env: Env) {
    this.handle = createDb(env.DATABASE_URL);
    // Without this, a dropped idle connection (DB restart, failover) emits an unhandled
    // 'error' event and Node kills the whole process.
    this.handle.pool.on('error', (err) => this.log.error(`idle db client error: ${err.message}`));
  }

  /** Raw database. Without a tenant context, RLS returns zero rows. Use forTenant() for real work. */
  get db(): Database {
    return this.handle.db;
  }

  /** Every tenant-scoped query goes through here. */
  forTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.handle.db, tenantId, fn);
  }

  /** Pre-tenant lookup by sub-domain slug (SECURITY DEFINER function, returns ids only). */
  async resolveTenant(slug: string): Promise<{ tenantId: string; status: string } | null> {
    const res = await this.handle.db.execute(sql`select tenant_id, status from app_resolve_tenant(${slug})`);
    const row = res.rows[0] as { tenant_id: string; status: string } | undefined;
    return row ? { tenantId: row.tenant_id, status: row.status } : null;
  }

  /** Pre-tenant lookup by the permanent QR/NFC table token. */
  async resolveTableToken(token: string) {
    const res = await this.handle.db.execute(
      sql`select tenant_id, branch_id, table_id, tenant_status from app_resolve_table_token(${token})`,
    );
    const row = res.rows[0] as
      { tenant_id: string; branch_id: string; table_id: string; tenant_status: string } | undefined;
    return row
      ? {
          tenantId: row.tenant_id,
          branchId: row.branch_id,
          tableId: row.table_id,
          tenantStatus: row.tenant_status,
        }
      : null;
  }

  /** For the metrics endpoint. `waiting` > 0 means queries are queueing for a free connection. */
  poolStats() {
    const p = this.handle.pool;
    return { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount };
  }

  async ping(): Promise<boolean> {
    await this.handle.db.execute(sql`select 1`);
    return true;
  }

  /** Runs AFTER the HTTP server stopped and in-flight requests finished (not before, like onModuleDestroy). */
  async onApplicationShutdown() {
    await this.handle.pool.end();
  }
}
