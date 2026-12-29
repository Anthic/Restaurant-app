import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import type { StaffRole } from '@ros/shared';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { sha256 } from './crypto.util';

export const ACCESS_TTL_S = 15 * 60;
export const MFA_TTL_S = 5 * 60;
export const SETUP_TTL_S = 10 * 60;
export const REFRESH_TTL_DAYS = 14;
export const PIN_SESSION_HOURS = 12;

const ISSUER = 'restaurant-os';

export interface Claims {
  staffId: string;
  tenantId: string;
  role: StaffRole;
}
type Purpose = 'access' | 'mfa' | 'setup';

@Injectable()
export class TokenService {
  private readonly key: Uint8Array;

  constructor(@Inject(ENV) env: Env) {
    this.key = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
  }

  private sign(purpose: Purpose, c: Claims, ttlSeconds: number) {
    return new SignJWT({ tid: c.tenantId, role: c.role, purpose })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(c.staffId)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`)
      .sign(this.key);
  }

  signAccess(c: Claims) {
    return this.sign('access', c, ACCESS_TTL_S);
  }
  signMfa(c: Claims) {
    return this.sign('mfa', c, MFA_TTL_S);
  }
  /** Can do ONE thing only: set up 2FA. Never accepted as an access token. */
  signSetup(c: Claims) {
    return this.sign('setup', c, SETUP_TTL_S);
  }
  verifySetup(token: string) {
    return this.verify(token, 'setup');
  }
  verifyAccess(token: string) {
    return this.verify(token, 'access');
  }
  verifyMfa(token: string) {
    return this.verify(token, 'mfa');
  }

  private async verify(token: string, purpose: Purpose): Promise<Claims | null> {
    try {
      // algorithms pinned: blocks "alg: none" and algorithm-confusion tricks.
      const { payload } = await jwtVerify(token, this.key, { algorithms: ['HS256'], issuer: ISSUER });
      // purpose check: a 5-minute "mfa" token can never be used as an access token.
      if (payload.purpose !== purpose || !payload.sub || typeof payload.tid !== 'string') return null;
      return { staffId: payload.sub, tenantId: payload.tid, role: payload.role as StaffRole };
    } catch {
      return null; // expired, bad signature, garbage: all the same to the caller
    }
  }

  /** Opaque random token. We keep only its hash, so a DB leak does not leak sessions. */
  newRefresh() {
    const token = randomBytes(32).toString('base64url');
    return { token, hash: sha256(token) };
  }
}
