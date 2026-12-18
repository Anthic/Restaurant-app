import { Controller, Get, Headers, Inject, Res, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { PublicRoute } from '../tenancy/tenancy';
import { MetricsService } from './metrics.service';

/** Constant-time comparison, so response time does not leak how many characters matched. */
function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

@Controller('metrics')
export class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Prometheus scrape endpoint. Not tenant-scoped, so @PublicRoute(), but NOT open to the world:
   * when METRICS_TOKEN is set it must be sent as "Authorization: Bearer <token>".
   * In production the token is mandatory (see config/env.ts). Locally it can be left empty.
   */
  @PublicRoute()
  @Get()
  async scrape(
    @Headers('authorization') auth: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const expected = this.env.METRICS_TOKEN;
    if (expected) {
      const given = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!sameToken(given, expected)) throw new UnauthorizedException();
    }
    reply.header('content-type', this.metrics.contentType);
    return this.metrics.render();
  }
}
