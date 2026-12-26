import { config } from 'dotenv';
import { resolve } from 'node:path';
import { z } from 'zod';

// Works from apps/api (dev) and from dist (production build).
config({ path: resolve(__dirname, '../../../../.env') });
config({ path: resolve(process.cwd(), '.env') });
config({ path: resolve(process.cwd(), '../../.env') });

const blank = z
  .string()
  .optional()
  .transform((v) => v || undefined);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z
      .string()
      .optional()
      .transform((v) => v || undefined),
    BASE_DOMAIN: z.string().min(1).default('localhost'),
    JWT_ACCESS_SECRET: z.string().min(32),
    AUTH_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64'),
    SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).default(0),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(100), // requests per minute per IP
    METRICS_TOKEN: z.string().min(16).optional(), // Bearer token for GET /metrics
    // Number of reverse proxies / load balancers in front of the API. 0 = clients connect directly.
    // It decides whose address counts as "the client", so rate limits cannot be dodged with a fake X-Forwarded-For.
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
    LOGIN_FAIL_MAX: z.coerce.number().int().min(1).default(20), // failed sign-ins per address per window
    LOGIN_FAIL_WINDOW_SEC: z.coerce.number().int().min(1).default(900),
    //mail validation

    // ---- email (staff invitations) ----
    // No SMTP_HOST in development: emails are printed to the console instead of sent.
    SMTP_HOST: blank,
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
    // tls = encrypted from the first byte (port 465), starttls = upgrades the connection (port 587),
    // none = plain text, for a local test mail server only (refused in production).
    SMTP_SECURE: z.enum(['tls', 'starttls', 'none']).default('tls'),
    SMTP_USER: blank,
    SMTP_PASS: blank,
    MAIL_FROM: blank, // "Restaurant OS" <you@gmail.com>
    // Where the invitation link points. {slug} becomes the restaurant's sub-domain.
    WEB_URL_TEMPLATE: z
      .string()
      .optional()
      .transform((v) => v || 'http://{slug}.localhost:3000'),
    INVITE_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(48),
  })
  .refine((e) => e.NODE_ENV !== 'production' || !!e.METRICS_TOKEN, {
    message: 'is required in production (otherwise /metrics would be open to everyone)',
    path: ['METRICS_TOKEN'],
  })
  .refine((e) => e.WEB_URL_TEMPLATE.includes('{slug}'), {
    message: 'must contain {slug}',
    path: ['WEB_URL_TEMPLATE'],
  })
  .refine((e) => !e.SMTP_HOST || !!e.MAIL_FROM, {
    message: 'is required when SMTP_HOST is set',
    path: ['MAIL_FROM'],
  })
  .refine((e) => !!e.SMTP_USER === !!e.SMTP_PASS, {
    message: 'SMTP_USER and SMTP_PASS must be set together',
    path: ['SMTP_PASS'],
  })
  .refine((e) => e.NODE_ENV !== 'production' || !!e.SMTP_HOST, {
    message: 'is required in production (invitations are sent by email)',
    path: ['SMTP_HOST'],
  })
  .refine((e) => e.NODE_ENV !== 'production' || e.SMTP_SECURE !== 'none', {
    message: 'must not be none in production (passwords and links would travel unencrypted)',
    path: ['SMTP_SECURE'],
  })
  .refine((e) => e.NODE_ENV !== 'production' || e.WEB_URL_TEMPLATE.startsWith('https://'), {
    message: 'must start with https:// in production',
    path: ['WEB_URL_TEMPLATE'],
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
