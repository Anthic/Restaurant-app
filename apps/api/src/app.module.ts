import { Module } from '@nestjs/common';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { HealthController } from './health/health.controller';
import { InvitesModule } from './invites/invites.module';
import { LifecycleModule } from './lifecycle/lifecycle.module';
import { MailModule } from './mail/mail.module';
import { MenuController } from './menu/menu.controller';
import { MetricsModule } from './metrics/metrics.module';
import { TenancyModule } from './tenancy/tenancy.module';
import { StaffModule } from './staff/staff.module';
import { ThrottleModule } from './throttle/throttle.module';
import { DevicesModule } from './devices/devices.module';
@Module({
  imports: [
    ConfigModule,
    LifecycleModule,
    DbModule,
    MetricsModule,
    ThrottleModule,
    TenancyModule,
    AuthModule,
    AuditModule,
    StaffModule,
    MailModule,
    InvitesModule,
    DevicesModule,
  ],
  controllers: [HealthController, MenuController],
})
export class AppModule {}
