import { Global, Module } from '@nestjs/common';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { LoginThrottleService } from './login-throttle.service';
import { MemoryThrottleStore, RedisThrottleStore, THROTTLE_STORE } from './throttle.store';

@Global()
@Module({
  providers: [
    {
      provide: THROTTLE_STORE,
      inject: [ENV],
      // Redis when configured (counters shared by every server instance), else memory (fine for one instance and for dev).
      useFactory: (env: Env) =>
        env.REDIS_URL ? new RedisThrottleStore(env.REDIS_URL) : new MemoryThrottleStore(),
    },
    LoginThrottleService,
  ],
  exports: [LoginThrottleService],
})
export class ThrottleModule {}
