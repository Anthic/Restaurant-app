import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { LifecycleService } from '../lifecycle/lifecycle.module';
import { PublicRoute } from '../tenancy/tenancy';

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DbService,
    private readonly lifecycle: LifecycleService,
  ) {}

  /** Liveness: "is the process alive?" Must NOT touch the DB. If it did, a DB blip would make
   *  the platform restart every healthy server and turn a small outage into a big one. */
  @PublicRoute()
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness: "should I receive traffic?" The load balancer uses this. */
  @PublicRoute()
  @Get('ready')
  ready() {
    return this.readiness();
  }

  /** Kept so `curl /health` still works. Same as ready. */
  @PublicRoute()
  @Get()
  check() {
    return this.readiness();
  }

  private async readiness() {
    if (this.lifecycle.isShuttingDown) {
      throw new ServiceUnavailableException({ code: 'SHUTTING_DOWN', message: 'Server is shutting down' });
    }
    try {
      await this.db.ping();
      return { status: 'ok' };
    } catch {
      throw new ServiceUnavailableException({ code: 'DB_UNAVAILABLE', message: 'Database is not reachable' });
    }
  }
}
