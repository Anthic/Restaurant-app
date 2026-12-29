import { HttpException, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { ipKey } from './ip-key';
import { THROTTLE_STORE, type ThrottleStore } from './throttle.store';

/** Wrong password/PIN and wrong setup code are guesses. NOT DEVICE_INVALID: a revoked tablet retrying must not lock the restaurant out. */
const GUESS_CODES = new Set(['AUTH_INVALID_CREDENTIALS', 'DEVICE_ENROLL_INVALID']);
const isBadCredentials = (e: unknown) =>
  e instanceof UnauthorizedException &&
  GUESS_CODES.has((e.getResponse() as { code?: string } | undefined)?.code ?? '');
/**
 * Limits FAILED logins per client address.
 *
 * Why not just the per-account lockout we already have? That stops guessing one account, but an attacker
 * who tries 4 passwords on each of 10,000 accounts never locks anything. Counting per address catches that,
 * and it also means an attacker cannot lock a victim out of their own account from one machine for long.
 *
 * Only failures count, so a kitchen full of staff behind one restaurant router can all sign in at shift
 * start. A success does NOT reset the counter, otherwise the attacker could log in to an account of their
 * own between guesses.
 */
@Injectable()
export class LoginThrottleService {
  private readonly log = new Logger('LoginThrottle');

  constructor(
    @Inject(THROTTLE_STORE) private readonly store: ThrottleStore,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Runs a login attempt unless this address is over its limit; counts it if it fails on credentials. */
  async run<T>(ip: string | undefined, attempt: () => Promise<T>): Promise<T> {
    const key = `login-fail:${ipKey(ip)}`;
    await this.assertAllowed(key);
    try {
      return await attempt();
    } catch (e) {
      if (isBadCredentials(e)) await this.recordFailure(key);
      throw e;
    }
  }

  private async assertAllowed(key: string) {
    try {
      const { count, ttlSec } = await this.store.peek(key);
      if (count >= this.env.LOGIN_FAIL_MAX) {
        this.log.warn(`login_throttled ${key} retry_after=${ttlSec}s`);
        throw new HttpException(
          {
            code: 'AUTH_TOO_MANY_ATTEMPTS',
            message: 'Too many failed sign-in attempts. Try again later.',
            retryAfter: ttlSec,
          },
          429,
        );
      }
    } catch (e) {
      if (e instanceof HttpException) throw e;
      // The limiter must never become the reason nobody can sign in. The per-account lockout still protects us.
      this.log.error(`throttle store unavailable, failing open: ${(e as Error).message}`);
    }
  }

  private async recordFailure(key: string) {
    try {
      await this.store.hit(key, this.env.LOGIN_FAIL_WINDOW_SEC);
    } catch (e) {
      this.log.error(`throttle store unavailable, failure not counted: ${(e as Error).message}`);
    }
  }
}
