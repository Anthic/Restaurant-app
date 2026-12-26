import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';
import { TotpService } from './totp.service';

@Module({
  controllers: [AuthController],
  exports: [PasswordService],
  providers: [
    AuthService,
    PasswordService,
    TokenService,
    TotpService,
    { provide: APP_GUARD, useClass: AuthGuard }, // global, like TenantGuard
  ],
})
export class AuthModule {}
