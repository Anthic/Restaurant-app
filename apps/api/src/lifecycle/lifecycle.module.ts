import { Global, Injectable, Module } from '@nestjs/common';

@Injectable()
export class LifecycleService {
  private shuttingDown = false;
  beginShutdown() {
    this.shuttingDown = true;
  }
  get isShuttingDown() {
    return this.shuttingDown;
  }
}

@Global()
@Module({
  providers: [LifecycleService],
  exports: [LifecycleService],
})
export class LifecycleModule {}
