import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { HealthController } from './health/health.controller';
import { LifecycleModule } from './lifecycle/lifecycle.module';
import { MenuController } from './menu/menu.controller';
import { MetricsModule } from './metrics/metrics.module';
import { TenancyModule } from './tenancy/tenancy.module';

@Module({
  imports: [ConfigModule, LifecycleModule, DbModule, MetricsModule, TenancyModule, AuthModule],
  controllers: [HealthController, MenuController],
})
export class AppModule {}
