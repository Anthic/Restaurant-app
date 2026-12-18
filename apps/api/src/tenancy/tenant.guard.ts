import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { DbService } from '../db/db.service';
import { extractSlug, IS_PUBLIC, type TenantContext } from './tenancy';

/**
 * Global guard. Closed by default: every route needs a resolvable, active tenant
 * unless it is explicitly marked @PublicRoute().
 *
 * This is layer 1 (who is the tenant). Layer 3 (RLS in Postgres) enforces it again at the data level.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  private readonly log = new Logger(TenantGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly db: DbService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest<FastifyRequest & { tenant?: TenantContext }>();
    const header = req.headers['x-tenant-slug'];

    const slug = extractSlug({
      host: req.headers.host,
      header: Array.isArray(header) ? header[0] : header,
      baseDomain: this.env.BASE_DOMAIN,
      allowHeader: this.env.NODE_ENV !== 'production',
    });
    if (!slug) throw new NotFoundException('Unknown restaurant');

    const found = await this.db.resolveTenant(slug);
    if (!found) throw new NotFoundException('Unknown restaurant');

    if (found.status === 'SUSPENDED' || found.status === 'CANCELLED') {
      this.log.warn(`blocked request for ${found.status} tenant ${slug}`);
      throw new ForbiddenException('This restaurant is not active');
    }

    req.tenant = { tenantId: found.tenantId, slug };
    return true;
  }
}
