import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { StaffRole } from '@ros/shared';

export const ALLOW_ANONYMOUS = 'allowAnonymous';
/** Route needs a tenant but NO logged-in user (login, refresh, public menu). */
export const AllowAnonymous = () => SetMetadata(ALLOW_ANONYMOUS, true);

export const ALLOW_SETUP_TOKEN = 'allowSetupToken';
/** Also accept the short "setup" token (owner blocked until 2FA is on). Only for the 2FA setup routes. */
export const AllowSetupToken = () => SetMetadata(ALLOW_SETUP_TOKEN, true);

export const ROLES_KEY = 'roles';
/** @Roles('OWNER','MANAGER'): only these roles. No @Roles means any logged-in staff. */
export const Roles = (...roles: StaffRole[]) => SetMetadata(ROLES_KEY, roles);

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: StaffRole;
  stationId: string | null;
  totpEnabled: boolean;
}

export const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<{ user?: AuthUser }>();
  if (!req.user) throw new Error('No user on request: route must not be @AllowAnonymous()');
  return req.user;
});
