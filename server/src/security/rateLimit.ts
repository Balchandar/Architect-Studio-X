// In-process fixed-window rate limiter and per-channel daily quotas.
//
// Limitation (documented in SECURITY_ASSESSMENT.md): state lives in this
// process. With N replicas the effective limit is N×max. A shared store
// (Redis) is required before horizontal scaling; the interface below is the
// seam for that.

export interface CounterStore {
  /** Increment the counter for `key` in the window starting at `windowStart`; returns the new count. */
  incr(key: string, windowStart: number, ttlMs: number): number;
}

export class MemoryCounterStore implements CounterStore {
  private m = new Map<string, { windowStart: number; count: number; expires: number }>();
  private ops = 0;
  constructor(private readonly now: () => number = Date.now) {}

  incr(key: string, windowStart: number, ttlMs: number): number {
    // Opportunistic sweep so idle keys don't accumulate unboundedly.
    if (++this.ops % 1000 === 0) {
      const t = this.now();
      for (const [k, v] of this.m) if (v.expires < t) this.m.delete(k);
    }
    const cur = this.m.get(key);
    if (!cur || cur.windowStart !== windowStart) {
      this.m.set(key, { windowStart, count: 1, expires: windowStart + ttlMs });
      return 1;
    }
    cur.count++;
    return cur.count;
  }
}

export interface LimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export class FixedWindowLimiter {
  constructor(
    private readonly store: CounterStore,
    private readonly windowMs: number,
    private readonly max: number,
    private readonly now: () => number = Date.now,
  ) {}

  check(key: string): LimitDecision {
    const t = this.now();
    const windowStart = t - (t % this.windowMs);
    const count = this.store.incr(`rl:${key}`, windowStart, this.windowMs);
    const allowed = count <= this.max;
    return {
      allowed,
      remaining: Math.max(0, this.max - count),
      retryAfterSec: allowed ? 0 : Math.ceil((windowStart + this.windowMs - t) / 1000),
    };
  }
}

const DAY = 24 * 60 * 60 * 1000;

export class DailyQuota {
  constructor(
    private readonly store: CounterStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** limit 0 = unlimited. */
  consume(key: string, limit: number): LimitDecision {
    if (limit <= 0) return { allowed: true, remaining: Infinity, retryAfterSec: 0 };
    const t = this.now();
    const dayStart = t - (t % DAY);
    const count = this.store.incr(`q:${key}`, dayStart, DAY);
    const allowed = count <= limit;
    return {
      allowed,
      remaining: Math.max(0, limit - count),
      retryAfterSec: allowed ? 0 : Math.ceil((dayStart + DAY - t) / 1000),
    };
  }
}
