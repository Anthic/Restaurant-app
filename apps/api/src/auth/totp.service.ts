import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { authenticator } from 'otplib';
import * as QRCode from 'qrcode';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { decrypt, encrypt, sha256 } from './crypto.util';

authenticator.options = { step: 30, digits: 6, window: 1 }; // accept +-30s clock drift

/** Recovery codes are shown as xxxx-xxxx-xxxx-xxxx, compared as 16 lowercase hex chars. */
export const normaliseCode = (s: string) => s.replace(/[\s-]/g, '').toLowerCase();

@Injectable()
export class TotpService {
  private readonly key: Buffer;

  constructor(@Inject(ENV) env: Env) {
    this.key = Buffer.from(env.AUTH_ENCRYPTION_KEY, 'base64');
  }

  newSecret() {
    return authenticator.generateSecret(20); // 160 bits, the RFC recommendation
  }
  seal(secret: string) {
    return encrypt(secret, this.key);
  }
  open(sealed: string) {
    return decrypt(sealed, this.key);
  }

  async enrolment(secret: string, email: string) {
    const otpauthUrl = authenticator.keyuri(email, 'Restaurant OS', secret);
    return { otpauthUrl, qrDataUrl: await QRCode.toDataURL(otpauthUrl), manualKey: secret };
  }

  /** Returns the 30-second time step the code belongs to, or null if invalid. */
  verify(code: string, secret: string): number | null {
    try {
      const delta = authenticator.checkDelta(code, secret);
      return delta === null ? null : Math.floor(Date.now() / 30_000) + delta;
    } catch {
      return null;
    }
  }

  newRecoveryCodes(count = 8) {
    const plain = Array.from({ length: count }, () =>
      randomBytes(8)
        .toString('hex')
        .replace(/(.{4})(?=.)/g, '$1-'),
    );
    return { plain, hashes: plain.map((c) => sha256(normaliseCode(c))) };
  }
}
