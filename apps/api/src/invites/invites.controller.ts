import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { RequestInfo } from '../audit/audit.service';
import { AllowAnonymous, CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators';
import { parse } from '../auth/dto';
import { staffId } from '../staff/staff.dto';
import { Tenant, type TenantContext } from '../tenancy/tenancy';
import { acceptInviteDto, createInviteDto } from './invites.dto';
import { InviteService } from './invites.service';

const info = (req: FastifyRequest): RequestInfo => ({ ip: req.ip, requestId: req.id });

/** Only the owner invites people. */
@Roles('OWNER')
@Controller('staff/invites')
export class InvitesController {
  constructor(private readonly invites: InviteService) {}

  @Get()
  list(@Tenant() t: TenantContext) {
    return this.invites.list(t);
  }

  @Post()
  create(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Body() body: unknown,
  ) {
    return this.invites.create(t, me, info(req), parse(createInviteDto, body));
  }

  @Post(':id/resend')
  @HttpCode(200)
  resend(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Param('id') id: string,
  ) {
    return this.invites.resend(t, me, info(req), parse(staffId, id));
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Param('id') id: string,
  ) {
    await this.invites.revoke(t, me, info(req), parse(staffId, id));
  }
}

/** The person clicking the emailed link. No sign-in: the token is the proof. */
@AllowAnonymous()
@Controller('auth/invite')
export class InviteAcceptController {
  constructor(private readonly invites: InviteService) {}

  @Post('accept')
  accept(@Tenant() t: TenantContext, @Req() req: FastifyRequest, @Body() body: unknown) {
    return this.invites.accept(t, info(req), parse(acceptInviteDto, body));
  }
}
