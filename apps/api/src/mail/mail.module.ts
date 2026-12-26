import { Global, Module } from '@nestjs/common';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { DevMailTransport, MAIL_TRANSPORT, SmtpMailTransport } from './mail.transport';

@Global()
@Module({
  providers: [
    {
      provide: MAIL_TRANSPORT,
      inject: [ENV],
      useFactory: (env: Env) => (env.SMTP_HOST ? new SmtpMailTransport(env) : new DevMailTransport()),
    },
  ],
  exports: [MAIL_TRANSPORT],
})
export class MailModule {}
