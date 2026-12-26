import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/all-exceptions.filter';
import type { Env } from './config/env';
import { MetricsService } from './metrics/metrics.service';

const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Builds the fully configured app WITHOUT listening. main.ts calls it, and so do the
 * integration tests, so a test exercises exactly the same plugins, hooks and filters as production.
 */
export async function createApp(env: Env): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      // `true` would believe ANY X-Forwarded-For header, so an attacker could pick a new "IP" per request and
      // dodge every rate limit. We trust exactly as many proxy hops as are really in front of us.
      trustProxy: (_addr: string, hop: number) => hop < env.TRUST_PROXY_HOPS, // hop 0 = the socket itself
      bodyLimit: 256 * 1024,
      connectionTimeout: 30_000, // slow or hung sockets are cut
      requestTimeout: 30_000,
      keepAliveTimeout: 65_000, // longer than a typical load balancer's 60s
      requestIdHeader: false,
      // Reuse a caller's id only if it looks sane (stops log injection), else make one.
      genReqId: (req: { headers: Record<string, string | string[] | undefined> }) => {
        const h = req.headers['x-request-id'];
        return typeof h === 'string' && REQUEST_ID_RE.test(h) ? h : randomUUID();
      },
      logger: {
        level: env.NODE_ENV === 'test' ? 'silent' : 'info',
        redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
      },
    }),
  );

  await app.register(helmet as any); // HSTS, nosniff, CSP, referrer-policy
  await app.register(cookie as any);
  await app.register(rateLimit as any, { max: env.RATE_LIMIT_MAX, timeWindow: '1 minute' });

  const fastify = app.getHttpAdapter().getInstance();
  const metrics = app.get(MetricsService);

  // A POST with "content-type: application/json" but NO body (refresh, logout, 2fa/setup,
  // browsers do this) would otherwise be rejected by Fastify with 400. Treat it as "no body".
  fastify.addHook('onRequest', async (req) => {
    const len = req.headers['content-length'];
    if ((len === undefined || len === '0') && !req.headers['transfer-encoding']) {
      delete req.headers['content-type'];
    }
  });

  fastify.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
    // Closed by default: tokens, staff lists and one-time passwords must never sit in a browser or proxy cache.
    // Only the public menu may be cached.
    if (!req.url.startsWith('/menu')) reply.header('Cache-Control', 'no-store');
  });

  // One metric per finished request. Unmatched URLs (scanners, typos) share a single "unmatched" label.
  fastify.addHook('onResponse', async (req, reply) => {
    metrics.observeHttp(
      req.method,
      req.routeOptions?.url ?? 'unmatched',
      reply.statusCode,
      reply.elapsedTime / 1000,
    );
  });

  app.useGlobalFilters(new AllExceptionsFilter());
  return app;
}
