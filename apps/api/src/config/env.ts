import { config } from 'dotenv';
import { resolve } from 'node:path';
import { z } from 'zod';

// Works from apps/api (dev) and from dist (production build).
config({ path: resolve(__dirname, '../../../../.env') });
config({ path: resolve(process.cwd(), '.env') });
config({ path: resolve(process.cwd(), '../../.env') });

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().optional(),
    BASE_DOMAIN: z.string().min(1).default('localhost'),
    JWT_ACCESS_SECRET: z.string().min(32),
    AUTH_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64'),
    SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).default(0),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(100), // requests per minute per IP
    METRICS_TOKEN: z.string().min(16).optional(), // Bearer token for GET /metrics
  })
  .refine((e) => e.NODE_ENV !== 'production' || !!e.METRICS_TOKEN, {
    message: 'is required in production (otherwise /metrics would be open to everyone)',
    path: ['METRICS_TOKEN'],
  });

export type Env = z.infer<typeof schema>;

/** Fail at boot, loudly, if configuration is wrong. Never at the first request. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment:\n${problems}`);
  }
  return parsed.data;
}
