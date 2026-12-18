import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Gauge, Histogram, Registry } from 'prom-client';
import { DbService } from '../db/db.service';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  private readonly httpDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration by method, route pattern and status',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  constructor(db: DbService) {
    // CPU, memory, event-loop lag, GC: the standard Node dashboard comes from these.
    collectDefaultMetrics({ register: this.registry });

    // Pool gauges are read at scrape time. "waiting" above 0 for a while means the pool is too small
    // or queries are too slow, which shows up here before users complain.
    const pool = (name: string, help: string, read: () => number) =>
      new Gauge({
        name,
        help,
        registers: [this.registry],
        collect() {
          this.set(read());
        },
      });
    pool('db_pool_connections_total', 'Open connections in the pool', () => db.poolStats().total);
    pool('db_pool_connections_idle', 'Idle connections in the pool', () => db.poolStats().idle);
    pool('db_pool_requests_waiting', 'Queries waiting for a free connection', () => db.poolStats().waiting);
  }

  /** `route` is the pattern ("/orders/:id"), never the real URL, so the number of label values stays small. */
  observeHttp(method: string, route: string, status: number, seconds: number) {
    this.httpDuration.observe({ method, route, status: String(status) }, seconds);
  }

  render() {
    return this.registry.metrics();
  }

  get contentType() {
    return this.registry.contentType;
  }
}
