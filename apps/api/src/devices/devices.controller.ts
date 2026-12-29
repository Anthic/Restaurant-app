import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AllowAnonymous, CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators';
import { parse } from '../auth/dto';
import type { RequestInfo } from '../audit/audit.service';
import { LoginThrottleService } from '../throttle/login-throttle.service';
import { Tenant, type TenantContext } from '../tenancy/tenancy';
import { createDeviceDto, deviceCreds, deviceId, enrollDto } from './devices.dto';
import { DevicesService } from './devices.service';

const info = (req: FastifyRequest): RequestInfo => ({ ip: req.ip, requestId: req.id });

/** Owner only: which tablets may sign floor staff in. */
@Roles('OWNER')
@Controller('devices')
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Get()
  list(@Tenant() t: TenantContext) {
    return this.devices.list(t);
  }

  @Post()
  create(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Body() body: unknown,
  ) {
    return this.devices.create(t, me.id, info(req), parse(createDeviceDto, body).label);
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(
    @Tenant() t: TenantContext,
    @CurrentUser() me: AuthUser,
    @Req() req: FastifyRequest,
    @Param('id') id: string,
  ) {
    await this.devices.revoke(t, me.id, info(req), parse(deviceId, id));
  }
}

/** What the tablet itself calls. No user yet: the device proves itself instead. */
@AllowAnonymous()
@Controller('auth/device')
export class DeviceAuthController {
  constructor(
    private readonly devices: DevicesService,
    private readonly throttle: LoginThrottleService,
  ) {}

  @Post('enroll')
  enroll(@Tenant() t: TenantContext, @Req() req: FastifyRequest, @Body() body: unknown) {
    const { code } = parse(enrollDto, body);
    return this.throttle.run(req.ip, () => this.devices.enroll(t, info(req), code));
  }

  @Get('staff')
  async staff(@Tenant() t: TenantContext, @Req() req: FastifyRequest) {
    await this.devices.authenticate(t, deviceCreds(req));
    return this.devices.floorStaff(t);
  }
}
