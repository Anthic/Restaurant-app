import { Body, Controller, Get, HttpCode, Param, Patch, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators';
import { parse } from '../auth/dto';
import type { RequestInfo } from '../audit/audit.service';
import { Tenant, type TenantContext } from '../tenancy/tenancy';
import { createStaffDto, resetPasswordDto, setPinDto, staffId, updateStaffDto } from './staff.dto';
import { StaffService } from './staff.service';

const info = (req: FastifyRequest): RequestInfo => ({ ip: req.ip, requestId: req.id });

/** Only the owner manages staff. A manager cannot create accounts or change anyone's password. */
@Roles('OWNER')
@Controller('staff')
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get()
  list(@Tenant() t: TenantContext) {
    return this.staff.list(t);
  }

  @Post()
  create(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Body() body: unknown,
  ) {
    return this.staff.create(t, me.id, info(req), parse(createStaffDto, body));
  }

  @Patch(':id')
  update(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.staff.update(t, me.id, info(req), parse(staffId, id), parse(updateStaffDto, body));
  }

  @Post(':id/pin')
  @HttpCode(200)
  setPin(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.staff.setPin(t, me.id, info(req), parse(staffId, id), parse(setPinDto, body));
  }

  @Post(':id/password')
  @HttpCode(200)
  resetPassword(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.staff.resetPassword(t, me.id, info(req), parse(staffId, id), parse(resetPasswordDto, body));
  }
}
