import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import * as argon2 from 'argon2';

const MAX_PARALLEL = 4; // each hash uses ~19MB RAM and one CPU core
const MAX_QUEUE = 50;

@Injectable()
export class PasswordService {
  private readonly opts: argon2.HashOptions = {
    type: argon2.argon2id,
    memoryCost: 19456, // OWASP minimum for argon2id
    timeCost: 2,
    parallelism: 1,
  };
  private readonly dummy = argon2.hash('timing-equaliser', this.opts);

  private active = 0;
  private readonly waiters: Array<() => void> = [];

  /** At most MAX_PARALLEL hashes at once. More wait in a queue; past MAX_QUEUE we say "busy". */
  private async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_PARALLEL) {
      if (this.waiters.length >= MAX_QUEUE) {
        // Shed load instead of eating all RAM, so the order path keeps breathing.
        throw new ServiceUnavailableException({
          code: 'BUSY',
          message: 'Too many sign-ins right now, retry shortly',
        });
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve)); // slot is handed to us
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next)
        next(); // pass our slot on
      else this.active--;
    }
  }

  hash(plain: string) {
    return this.run(() => argon2.hash(plain, this.opts));
  }

  /** Always does one real verify, so "no such user" takes as long as "wrong password". */
  async verify(hash: string | null | undefined, plain: string): Promise<boolean> {
    try {
      const ok = await this.run(async () => argon2.verify(hash ?? (await this.dummy), plain));
      return ok && !!hash;
    } catch (e) {
      if (e instanceof ServiceUnavailableException) throw e; // "busy" must not look like "wrong password"
      return false;
    }
  }
}
