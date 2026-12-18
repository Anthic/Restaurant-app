import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';

export interface TenantContext {
  tenantId: string;
  slug: string;
}

export const IS_PUBLIC = 'isPublicRoute';

/** Marks a route that needs no tenant (health check, platform-level endpoints). Everything else is closed by default. */
export const PublicRoute = () => SetMetadata(IS_PUBLIC, true);

/** Inject the resolved tenant into a controller method:  list(@Tenant() t: TenantContext) */
export const Tenant = createParamDecorator((_data: unknown, ctx: ExecutionContext): TenantContext => {
  const req = ctx.switchToHttp().getRequest<{ tenant?: TenantContext }>();
  if (!req.tenant) throw new Error('Tenant missing on request: is the route marked @PublicRoute()?');
  return req.tenant;
});

const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/;

/**
 * Pure function so it can be unit-tested: pick the tenant slug from the request.
 *  - production: only the sub-domain counts  (acme.yourapp.com -> acme)
 *  - development/test: the x-tenant-slug header also works, so you can use curl/Postman without DNS
 */
export function extractSlug(opts: {
  host: string | undefined;
  header: string | undefined;
  baseDomain: string;
  allowHeader: boolean;
}): string | null {
  if (opts.allowHeader && opts.header && SLUG_RE.test(opts.header)) return opts.header;

  const host = (opts.host ?? '').toLowerCase().split(':')[0] ?? '';
  const suffix = `.${opts.baseDomain.toLowerCase()}`;
  if (!host.endsWith(suffix)) return null;
  const slug = host.slice(0, -suffix.length);
  return SLUG_RE.test(slug) ? slug : null;
}
