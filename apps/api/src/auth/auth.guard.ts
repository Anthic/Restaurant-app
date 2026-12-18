import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { staff } from '@ros/db';
import type { StaffRole } from '@ros/shared';
import { DbService } from '../db/db.service';
import { IS_PUBLIC, type TenantContext } from '../tenancy/tenancy';
import { ALLOW_ANONYMOUS, ALLOW_SETUP_TOKEN, type AuthUser, ROLES_KEY } from './auth.decorators';
import { AuthErrors } from './auth.errors';
import { TokenService } from './token.service';

/** Global guard, closed by default. Runs AFTER TenantGuard (so req.tenant exists). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly db: DbService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (
      this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets) ||
      this.reflector.getAllAndOverride<boolean>(ALLOW_ANONYMOUS, targets)
    ) {
      return true;
    }

    const req = ctx.switchToHttp().getRequest<FastifyRequest & { tenant?: TenantContext; user?: AuthUser }>();
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    const allowSetup = this.reflector.getAllAndOverride<boolean>(ALLOW_SETUP_TOKEN, targets);
    const claims = token
      ? ((await this.tokens.verifyAccess(token)) ??
        (allowSetup ? await this.tokens.verifySetup(token) : null))
      : null;

    // The token's tenant MUST equal the tenant from the sub-domain.
    if (!claims || !req.tenant || claims.tenantId !== req.tenant.tenantId) {
      throw AuthErrors.tokenInvalid();
    }

    // The token is a claim; the database is the truth (role changed? staff switched off?).
    const user = await this.db.forTenant(claims.tenantId, async (tx) => {
      const [u] = await tx.select().from(staff).where(eq(staff.id, claims.staffId)).limit(1);
      return u;
    });
    if (!user || !user.isActive) throw AuthErrors.tokenInvalid();

    const allowed = this.reflector.getAllAndOverride<StaffRole[] | undefined>(ROLES_KEY, targets);
    if (allowed && !allowed.includes(user.role)) throw AuthErrors.forbidden();

    req.user = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      stationId: user.stationId,
      totpEnabled: user.totpEnabled,
    };
    return true;
  }
}
