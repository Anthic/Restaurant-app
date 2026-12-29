import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ENV } from '../config/config.module';
import { deviceCreds } from '../devices/devices.dto';
import { DevicesService } from '../devices/devices.service';
import type { Env } from '../config/env';
import { Tenant, type TenantContext } from '../tenancy/tenancy';
import { AllowAnonymous, AllowSetupToken, CurrentUser, Roles, type AuthUser } from './auth.decorators';
import { AuthService, type Session } from './auth.service';
import { changePasswordDto, disableDto, enableDto, loginDto, mfaDto, parse, pinLoginDto } from './dto';
import { LoginThrottleService } from '../throttle/login-throttle.service';

const COOKIE = 'ros_rt';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly throttle: LoginThrottleService,
    private readonly devices: DevicesService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @AllowAnonymous()
  @Post('login')
  @HttpCode(200)
  async login(
    @Tenant() t: TenantContext,
    @Req() req: FastifyRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const dto = parse(loginDto, body);
    const r = await this.throttle.run(req.ip, () => this.auth.login(t, dto.email, dto.password));
    return r.status === 'OK' ? this.finish(reply, r) : r;
  }

  @AllowAnonymous()
  @Post('login/2fa')
  @HttpCode(200)
  async login2fa(
    @Tenant() t: TenantContext,
    @Req() req: FastifyRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const dto = parse(mfaDto, body);
    // Same counter as the password step: guessing 6-digit codes is a failed login too.
    const s = await this.throttle.run(req.ip, () => this.auth.loginWith2fa(t, dto.mfaToken, dto.code));
    return this.finish(reply, s);
  }

  /** Floor staff: tap name + PIN on a registered tablet. The device is checked FIRST. */
  @AllowAnonymous()
  @Post('pin/login')
  @HttpCode(200)
  async pinLogin(
    @Tenant() t: TenantContext,
    @Req() req: FastifyRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const dto = parse(pinLoginDto, body);
    const device = await this.devices.authenticate(t, deviceCreds(req));
    const s = await this.throttle.run(req.ip, () => this.auth.pinLogin(t, device.id, dto.staffId, dto.pin));
    await this.devices.touch(t, device.id);
    return this.finish(reply, s);
  }

  @AllowAnonymous()
  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @Tenant() t: TenantContext,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.finish(reply, await this.auth.refresh(t, req.cookies[COOKIE]));
  }

  @AllowAnonymous()
  @Post('logout')
  @HttpCode(204)
  async logout(
    @Tenant() t: TenantContext,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.auth.logout(t, req.cookies[COOKIE]);
    reply.clearCookie(COOKIE, { path: '/auth' });
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return user;
  }

  @AllowSetupToken()
  @Post('2fa/setup')
  @HttpCode(200)
  setup(@Tenant() t: TenantContext, @CurrentUser() user: AuthUser) {
    return this.auth.setup2fa(t, user.id);
  }

  @AllowSetupToken()
  @Post('2fa/enable')
  @HttpCode(200)
  enable(@Tenant() t: TenantContext, @CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.auth.enable2fa(t, user.id, parse(enableDto, body).code);
  }

  @Post('2fa/disable')
  @HttpCode(204)
  async disable(@Tenant() t: TenantContext, @CurrentUser() user: AuthUser, @Body() body: unknown) {
    const dto = parse(disableDto, body);
    await this.auth.disable2fa(t, user.id, dto.password, dto.code);
  }

  /** Owner only. Staff have no way to change a password: the owner does it for them (POST /staff/:id/password). */
  @Roles('OWNER')
  @Post('password')
  @HttpCode(204)
  async changePassword(
    @Tenant() t: TenantContext,
    @CurrentUser() user: AuthUser,
    @Req() req: FastifyRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const dto = parse(changePasswordDto, body);
    await this.auth.changePassword(
      t,
      user.id,
      { ip: req.ip, requestId: req.id },
      dto.currentPassword,
      dto.newPassword,
      dto.code,
    );
    reply.clearCookie(COOKIE, { path: '/auth' }); // every session was revoked, this one included
  }

  /** The refresh token goes ONLY into the httpOnly cookie, never into the JSON body. */
  private finish(reply: FastifyReply, s: Session) {
    reply.setCookie(COOKIE, s.refreshToken, {
      httpOnly: true, // JavaScript cannot read it, so XSS cannot steal it
      secure: this.env.NODE_ENV === 'production',
      sameSite: 'strict', // not sent on cross-site requests (CSRF)
      path: '/auth', // the browser sends it only to /auth/*
      maxAge: s.refreshTtlSec,
    });
    return { status: s.status, accessToken: s.accessToken, user: s.user };
  }
}
