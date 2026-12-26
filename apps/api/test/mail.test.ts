import { Logger } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env';
import { esc, inviteEmail } from '../src/mail/invite.email';
import { DevMailTransport } from '../src/mail/mail.transport';

const base = {
  DATABASE_URL: 'postgres://x',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
};
const prod = {
  ...base,
  NODE_ENV: 'production',
  METRICS_TOKEN: 'm'.repeat(16),
  SMTP_HOST: 'smtp.gmail.com',
  MAIL_FROM: '"Restaurant OS" <owner@gmail.com>',
  WEB_URL_TEMPLATE: 'https://{slug}.example.com',
};
const bad = (env: Record<string, string>) => {
  try {
    loadEnv(env);
    return '';
  } catch (e) {
    return (e as Error).message;
  }
};

describe('email settings', () => {
  it('need nothing in development: emails are printed, links point at localhost', () => {
    const env = loadEnv(base);
    expect(env.SMTP_HOST).toBeUndefined();
    expect(env.WEB_URL_TEMPLATE).toBe('http://{slug}.localhost:3000');
    expect(env.INVITE_TTL_HOURS).toBe(48);
    expect(env.SMTP_PORT).toBe(465);
    expect(env.SMTP_SECURE).toBe('tls');
  });

  it('treat an empty line in .env as "not set"', () => {
    const env = loadEnv({
      ...base,
      SMTP_HOST: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      MAIL_FROM: '',
      WEB_URL_TEMPLATE: '',
    });
    expect(env.SMTP_HOST).toBeUndefined();
    expect(env.WEB_URL_TEMPLATE).toBe('http://{slug}.localhost:3000');
  });

  it('accept a normal Gmail setup in production', () => {
    const env = loadEnv({ ...prod, SMTP_USER: 'owner@gmail.com', SMTP_PASS: 'abcd efgh ijkl mnop' });
    expect(env.SMTP_HOST).toBe('smtp.gmail.com');
  });

  it('are required in production, and refuse unencrypted mail and http links there', () => {
    expect(bad({ ...prod, SMTP_HOST: '' })).toContain('SMTP_HOST');
    expect(bad({ ...prod, SMTP_SECURE: 'none' })).toContain('SMTP_SECURE');
    expect(bad({ ...prod, WEB_URL_TEMPLATE: 'http://{slug}.example.com' })).toContain('WEB_URL_TEMPLATE');
  });

  it('need a sender, matching credentials and a {slug} placeholder', () => {
    expect(bad({ ...base, SMTP_HOST: 'localhost' })).toContain('MAIL_FROM');
    expect(bad({ ...base, SMTP_USER: 'someone' })).toContain('SMTP_PASS');
    expect(bad({ ...base, WEB_URL_TEMPLATE: 'https://example.com' })).toContain('{slug}');
  });
});

describe('invitation email', () => {
  const parts = {
    name: 'Rahim',
    inviter: 'Owner',
    restaurant: 'Cafe Dhaka',
    role: 'WAITER',
    link: 'https://cafe.example.com/accept-invite#token=abc_DEF-123',
    expiresAt: new Date('2026-12-28T10:00:00Z'),
  };

  it('has the link in both the text and the HTML version, and says when it expires', () => {
    const m = inviteEmail(parts);
    expect(m.subject).toBe('Join Cafe Dhaka on Restaurant OS');
    expect(m.text).toContain(parts.link);
    expect(m.html).toContain(`href="${parts.link}"`);
    expect(m.text).toContain('Mon, 28 Dec 2026 10:00:00 GMT');
    expect(m.text).toContain('a waiter');
  });

  it('never turns a name into HTML', () => {
    const evil = '<script>alert(1)</script> "x" & \'y\'';
    const m = inviteEmail({ ...parts, name: evil, inviter: evil, restaurant: evil });
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
    expect(esc('a&b<c>"d\'')).toBe('a&amp;b&lt;c&gt;&quot;d&#39;');
  });
});

describe('DevMailTransport', () => {
  it('keeps only the last 50 emails', async () => {
    Logger.overrideLogger(false); // it would print all 60 emails
    const t = new DevMailTransport();
    for (let i = 0; i < 60; i++) await t.send({ to: `u${i}@x.test`, subject: 's', text: 't', html: 'h' });
    expect(t.outbox).toHaveLength(50);
    expect(t.outbox[0]!.to).toBe('u10@x.test');
  });
});
