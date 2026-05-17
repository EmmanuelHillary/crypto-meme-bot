/**
 * Token-bucket rate limiter.
 *
 * Usage:
 *   const heliusLimiter = new RateLimiter({ tokensPerSecond: 8, burst: 8 });
 *   await heliusLimiter.acquire();   // resolves when a token is available
 *   await axios.get(...);
 *
 * Why token bucket over a fixed window?
 *   - Smooths spikes (burst) while enforcing average rate.
 *   - Easy to reason about: "8 req/sec sustained, 8 burst capacity".
 *
 * Helius free tier is 10/sec. We default to 8/sec to leave headroom for
 * the webhook-receive thread (which uses no quota) and any retries.
 * Birdeye free tier is ~1/sec — instantiate a separate limiter at 0.8/sec.
 */

export interface RateLimiterOptions {
  tokensPerSecond: number;
  burst?: number; // max bucket size; defaults to tokensPerSecond
}

export class RateLimiter {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private tokens: number;
  private lastRefill: number;
  private waiters: Array<() => void> = [];

  constructor(opts: RateLimiterOptions) {
    if (opts.tokensPerSecond <= 0) {
      throw new Error('tokensPerSecond must be > 0');
    }
    this.capacity = opts.burst ?? opts.tokensPerSecond;
    this.refillPerMs = opts.tokensPerSecond / 1000;
    this.tokens = this.capacity;
    this.lastRefill = Date.now();
  }

  /** Resolves once a token is available. */
  acquire(): Promise<void> {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      this.scheduleNext();
    });
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    this.lastRefill = now;
  }

  private scheduleNext(): void {
    if (this.waiters.length === 0) return;
    const tokensNeeded = 1 - this.tokens;
    const waitMs = Math.max(1, Math.ceil(tokensNeeded / this.refillPerMs));
    setTimeout(() => this.drain(), waitMs);
  }

  private drain(): void {
    this.refill();
    while (this.waiters.length > 0 && this.tokens >= 1) {
      this.tokens -= 1;
      const next = this.waiters.shift()!;
      next();
    }
    if (this.waiters.length > 0) this.scheduleNext();
  }
}
