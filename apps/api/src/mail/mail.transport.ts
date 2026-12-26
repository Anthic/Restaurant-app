import { Logger, type OnModuleDestroy } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import type { Env } from '../config/env';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Anything that can deliver one email. Gmail today, Resend or SES tomorrow: only this class changes. */
export interface MailTransport {
  send(message: MailMessage): Promise<void>;
}

// Symbol.for = one shared value however many copies of this file get loaded (the tests load the built app and this file separately).
export const MAIL_TRANSPORT = Symbol.for('ros.MAIL_TRANSPORT');

/** Real delivery over SMTP. Works with Gmail (smtp.gmail.com + an App Password), Resend, SES, anything. */
export class SmtpMailTransport implements MailTransport, OnModuleDestroy {
  private readonly smtp: Transporter;
  private readonly from: string;

  constructor(env: Env) {
    this.from = env.MAIL_FROM!;
    this.smtp = createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE === 'tls',
      requireTLS: env.SMTP_SECURE === 'starttls', // never fall back to plain text and send the password in the clear
      ignoreTLS: env.SMTP_SECURE === 'none',
      tls: { minVersion: 'TLSv1.2' },
      auth: env.SMTP_USER && env.SMTP_PASS ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      // A slow mail server must not hang the request that asked for the email.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }

  async send(m: MailMessage) {
    await this.smtp.sendMail({ from: this.from, to: m.to, subject: m.subject, text: m.text, html: m.html });
  }

  onModuleDestroy() {
    this.smtp.close();
  }
}

/**
 * Development and tests, when no SMTP server is configured: prints the email to the console and keeps the
 * last few in memory. The text contains the invitation link, so this must never run in production
 * (the environment check refuses to start production without SMTP_HOST).
 */
export class DevMailTransport implements MailTransport {
  private readonly log = new Logger('DevMail');
  readonly outbox: MailMessage[] = [];

  async send(m: MailMessage) {
    this.outbox.push(m);
    if (this.outbox.length > 50) this.outbox.shift();
    this.log.warn(`no SMTP_HOST set, email NOT sent. To: ${m.to}\nSubject: ${m.subject}\n${m.text}`);
  }
}
