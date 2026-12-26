import { Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';

export interface Hit {
  count: number;
  /** Seconds until this counter resets. */
  ttlSec: number;
}

/** A counter with an expiry. In memory for one server, in Redis when there are several. */
export interface ThrottleStore {
  /** +1, starting a fresh window if there is none. The window does NOT slide: it ends `windowSec` after the first hit. */
  hit(key: string, windowSec: number): Promise<Hit>;
  /** Current count, without changing it. */
  peek(key: string): Promise<Hit>;
}

export const THROTTLE_STORE = Symbol('THROTTLE_STORE');

export class MemoryThrottleStore implements ThrottleStore {
  private readonly m = new Map<string, { count: number; expiresAt: number }>();
  private static readonly MAX_KEYS = 100_000; // an attacker rotating addresses cannot grow memory forever

  constructor(private readonly now: () => number = Date.now) {}

  async hit(key: string, windowSec: number): Promise<Hit> {
    const t = this.now();
    let e = this.m.get(key);
    if (!e || e.expiresAt <= t) {
      this.sweep(t);
      e = { count: 0, expiresAt: t + windowSec * 1000 };
      this.m.set(key, e);
    }
    e.count++;
    return this.view(e, t);
  }

  async peek(key: string): Promise<Hit> {
    const t = this.now();
    const e = this.m.get(key);
    return !e || e.expiresAt <= t ? { count: 0, ttlSec: 0 } : this.view(e, t);
  }

  private view(e: { count: number; expiresAt: number }, t: number): Hit {
    return { count: e.count, ttlSec: Math.max(1, Math.ceil((e.expiresAt - t) / 1000)) };
  }

  /** Called when a new key is added: drop expired entries, and if still full, the oldest ones. */
  private sweep(t: number) {
    if (this.m.size < MemoryThrottleStore.MAX_KEYS) return;
    for (const [k, v] of this.m) if (v.expiresAt <= t) this.m.delete(k);
    for (const k of this.m.keys()) {
      if (this.m.size < MemoryThrottleStore.MAX_KEYS * 0.9) break;
      this.m.delete(k); // Map iterates in insertion order: oldest first
    }
  }
}

// INCR and EXPIRE in one atomic step: if the server died between two separate commands, the key would never expire.
const HIT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {c, redis.call('PTTL', KEYS[1])}
`;

export class RedisThrottleStore implements ThrottleStore, OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Throttle');
  private readonly redis: Redis;

  constructor(url: string) {
    this.redis = new Redis(url, {
      // When Redis is down we want an immediate error (and the caller fails open), not a request that hangs.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      commandTimeout: 1000,
    });
    let warned = false;
    this.redis.on('error', (e) => {
      if (!warned)
        this.log.error(
          `redis error: ${e.message || (e as NodeJS.ErrnoException).code || e.name} (login throttle fails open until it is back)`,
        );
      warned = true;
    });
    this.redis.on('ready', () => (warned = false));
  }

  /** Wait (briefly) for the connection at boot, so the very first login is already counted. If Redis is down we start anyway. */
  async onModuleInit() {
    if (this.redis.status === 'ready') return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      this.redis.once('ready', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async hit(key: string, windowSec: number): Promise<Hit> {
    const [count, pttl] = (await this.redis.eval(HIT, 1, key, windowSec * 1000)) as [number, number];
    return { count, ttlSec: Math.max(1, Math.ceil(pttl / 1000)) };
  }

  async peek(key: string): Promise<Hit> {
    const [count, pttl] = await Promise.all([this.redis.get(key), this.redis.pttl(key)]);
    return count === null
      ? { count: 0, ttlSec: 0 }
      : { count: Number(count), ttlSec: Math.max(1, Math.ceil(pttl / 1000)) };
  }

  async onModuleDestroy() {
    await this.redis.quit().catch(() => this.redis.disconnect());
  }
}
