import { UnauthorizedException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/config/env';
import type { DbService } from '../src/db/db.service';
import { MetricsController } from '../src/metrics/metrics.controller';
import { MetricsService } from '../src/metrics/metrics.service';

const db = { poolStats: () => ({ total: 3, idle: 2, waiting: 1 }) } as unknown as DbService;
const reply = { header: () => reply } as never;

describe('MetricsService', () => {
  it('records requests by route pattern, status and shows DB pool gauges', async () => {
    const m = new MetricsService(db);
    m.observeHttp('GET', '/orders/:id', 200, 0.042);
    m.observeHttp('GET', '/orders/:id', 404, 0.003);
    const out = await m.render();

    expect(out).toContain(
      'http_request_duration_seconds_count{method="GET",route="/orders/:id",status="200"} 1',
    );
    expect(out).toContain(
      'http_request_duration_seconds_count{method="GET",route="/orders/:id",status="404"} 1',
    );
    expect(out).toContain('db_pool_connections_total 3');
    expect(out).toContain('db_pool_requests_waiting 1');
    expect(out).toContain('process_cpu_user_seconds_total'); // default Node metrics are on
  });
});

describe('GET /metrics access', () => {
  const m = new MetricsService(db);
  const controller = (token?: string) => new MetricsController(m, { METRICS_TOKEN: token } as Env);

  it('is open when no token is configured (local development)', async () => {
    await expect(controller().scrape(undefined, reply)).resolves.toContain('http_request_duration_seconds');
  });
  it('requires the exact bearer token when one is configured', async () => {
    const c = controller('a-long-random-metrics-token');
    await expect(c.scrape(undefined, reply)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(c.scrape('Bearer wrong', reply)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(c.scrape('a-long-random-metrics-token', reply)).rejects.toBeInstanceOf(
      UnauthorizedException,
    ); // no "Bearer "
    await expect(c.scrape('Bearer a-long-random-metrics-token', reply)).resolves.toBeTypeOf('string');
  });
});
