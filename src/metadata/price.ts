/**
 * Historical SOL/USD price lookup.
 *
 * Strategy (post-Birdeye-429-incident):
 *
 * 1. **Bulk-prefetch via CoinGecko before the main PnL loop.** One call to
 *    `/coins/solana/market_chart/range` returns hourly candles for any
 *    range up to 90 days. We round each returned timestamp to its hour and
 *    write the price to `price_cache`. After this, every per-swap lookup
 *    hits the cache instead of an external API.
 *
 *    Why CoinGecko, not Birdeye:
 *      - CoinGecko free tier: ~10–30 calls/min, no API key required
 *      - Birdeye free tier: ~1 call/sec AND a low daily quota — the
 *        previous run hit 429 on 200+ consecutive lookups
 *
 * 2. **Cache is now hour-keyed** (the column is still named `minute_ts` for
 *    backward compat, but we treat it as a unix-second timestamp aligned to
 *    the hour). SOL doesn't typically move >1% within an hour, so this is
 *    fine for PnL accuracy.
 *
 * 3. **Birdeye is a soft fallback** for individual misses. After 3 Birdeye
 *    429s in a single process lifetime we trip a circuit breaker and stop
 *    trying it — there's no point and the noise floods the log.
 *
 * 4. **Jupiter Lite Price API** still handles current/very-recent prices
 *    (last few minutes) where neither bulk source has data yet.
 */

import axios from 'axios';
import { getDb } from '../db';
import { RateLimiter } from '../utils/rateLimiter';
import { withRetry } from '../utils/retry';
import { logger } from '../utils/logger';
import type { AppConfig } from '../config';
import { SOL_MINT } from '../utils/solana';

const birdeyeLimiter = new RateLimiter({ tokensPerSecond: 0.5, burst: 1 });
const coingeckoLimiter = new RateLimiter({ tokensPerSecond: 0.5, burst: 2 });
const jupLimiter = new RateLimiter({ tokensPerSecond: 2, burst: 4 });

let _birdeyeKey: string | null = null;
let _birdeye429Count = 0;
const BIRDEYE_CIRCUIT_TRIP_AT = 3;

export function initPriceModule(config: AppConfig): void {
  _birdeyeKey = config.birdeye.apiKey;
}

function hourKey(unixSec: number): number {
  return Math.floor(unixSec / 3600) * 3600;
}

interface PriceCacheRow {
  minute_ts: number;
  sol_usd: number;
  fetched_at: number;
}

function readCache(bucketTs: number): number | null {
  const row = getDb()
    .prepare<[number], PriceCacheRow>(
      `SELECT minute_ts, sol_usd, fetched_at FROM price_cache WHERE minute_ts = ?`
    )
    .get(bucketTs);
  return row ? row.sol_usd : null;
}

function writeCache(bucketTs: number, price: number): void {
  getDb()
    .prepare(
      `INSERT INTO price_cache (minute_ts, sol_usd, fetched_at) VALUES (?, ?, ?)
       ON CONFLICT(minute_ts) DO UPDATE SET sol_usd = excluded.sol_usd, fetched_at = excluded.fetched_at`
    )
    .run(bucketTs, price, Date.now());
}

function writeCacheBulk(rows: Array<{ ts: number; price: number }>): void {
  if (rows.length === 0) return;
  const stmt = getDb().prepare(
    `INSERT INTO price_cache (minute_ts, sol_usd, fetched_at) VALUES (?, ?, ?)
     ON CONFLICT(minute_ts) DO UPDATE SET sol_usd = excluded.sol_usd, fetched_at = excluded.fetched_at`
  );
  const now = Date.now();
  const trans = getDb().transaction((batch: Array<{ ts: number; price: number }>) => {
    for (const r of batch) stmt.run(r.ts, r.price, now);
  });
  trans(rows);
}

// ---------------------------------------------------------------------------
// Bulk prefetch
// ---------------------------------------------------------------------------

/**
 * Fill the price cache for a time range in a single CoinGecko call (with
 * Birdeye as fallback). Idempotent — safe to call before every PnL run.
 *
 * Returns the number of cache entries written/refreshed.
 */
export async function prefetchSolPriceRange(
  startSec: number,
  endSec: number
): Promise<number> {
  if (endSec <= startSec) return 0;

  // Pad both ends by 1 hour so the floor(hourly) lookup at the edges always
  // resolves to a cached candle.
  const paddedStart = startSec - 3600;
  const paddedEnd = endSec + 3600;

  // First check what fraction of the range we already have cached.
  const expectedHours = Math.ceil((paddedEnd - paddedStart) / 3600);
  const have = countCachedHoursInRange(paddedStart, paddedEnd);
  if (have >= expectedHours * 0.95) {
    logger.debug('Prefetch skipped: cache covers range', { have, expectedHours });
    return 0;
  }

  let written = 0;
  try {
    const points = await fetchCoingeckoRange(paddedStart, paddedEnd);
    if (points.length > 0) {
      writeCacheBulk(points.map((p) => ({ ts: hourKey(p.ts), price: p.price })));
      written = points.length;
      logger.info('Prefetched SOL prices via CoinGecko', {
        rangeHours: expectedHours,
        cachedHours: written,
      });
      return written;
    }
  } catch (err) {
    logger.warn('CoinGecko bulk prefetch failed; will fall back to single lookups', {
      error: (err as Error).message,
    });
  }

  // Fallback: try Birdeye bulk (1H candles cover 30 days easily).
  if (_birdeyeKey && _birdeye429Count < BIRDEYE_CIRCUIT_TRIP_AT) {
    try {
      const points = await fetchBirdeyeRange(paddedStart, paddedEnd, '1H');
      if (points.length > 0) {
        writeCacheBulk(points.map((p) => ({ ts: hourKey(p.ts), price: p.price })));
        written = points.length;
        logger.info('Prefetched SOL prices via Birdeye fallback', { cachedHours: written });
      }
    } catch (err) {
      logger.warn('Birdeye bulk prefetch also failed', { error: (err as Error).message });
    }
  }

  return written;
}

function countCachedHoursInRange(startSec: number, endSec: number): number {
  const row = getDb()
    .prepare<[number, number], { c: number }>(
      `SELECT COUNT(*) AS c FROM price_cache WHERE minute_ts BETWEEN ? AND ?`
    )
    .get(startSec, endSec);
  return row?.c ?? 0;
}

// ---------------------------------------------------------------------------
// Single-point lookup
// ---------------------------------------------------------------------------

/**
 * Get SOL/USD price at a given unix-second timestamp.
 * Returns null only if all sources have been exhausted.
 */
export async function getSolUsdAt(unixSec: number): Promise<number | null> {
  const key = hourKey(unixSec);
  const cached = readCache(key);
  if (cached !== null) return cached;

  // Try Birdeye hourly candle (skipped after circuit-breaker trip).
  if (_birdeyeKey && _birdeye429Count < BIRDEYE_CIRCUIT_TRIP_AT) {
    try {
      const price = await fetchBirdeyeHistorical(key);
      if (price !== null) {
        writeCache(key, price);
        return price;
      }
    } catch (err) {
      // Birdeye failures are tracked in the underlying fetcher (429 counter).
      logger.debug('Birdeye single lookup failed', {
        hour: key,
        error: (err as Error).message,
      });
    }
  }

  // Last resort for very recent timestamps: Jupiter "now" price.
  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - unixSec);
  if (ageSec < 600) {
    try {
      const price = await fetchJupiterCurrent();
      if (price !== null) {
        writeCache(key, price);
        return price;
      }
    } catch (err) {
      logger.warn('Jupiter current price failed', { error: (err as Error).message });
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Source-specific fetchers
// ---------------------------------------------------------------------------

/** CoinGecko bulk: returns one point per hour for ranges up to ~90 days. */
async function fetchCoingeckoRange(
  startSec: number,
  endSec: number
): Promise<Array<{ ts: number; price: number }>> {
  await coingeckoLimiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.get(
        'https://api.coingecko.com/api/v3/coins/solana/market_chart/range',
        {
          timeout: 30_000,
          params: { vs_currency: 'usd', from: startSec, to: endSec },
          // Free tier is per-IP rate-limited; fail-fast on 429 so the retry
          // helper backs off correctly.
          validateStatus: (s) => (s >= 200 && s < 300) || s === 429,
        }
      );
      if (res.status === 429) {
        const e = new Error('coingecko rate limited');
        (e as Error & { response?: { status: number } }).response = { status: 429 };
        throw e;
      }
      const prices = res.data?.prices as Array<[number, number]> | undefined;
      if (!Array.isArray(prices)) return [];
      return prices
        .filter(([ms, p]) => Number.isFinite(ms) && Number.isFinite(p))
        .map(([ms, p]) => ({ ts: Math.floor(ms / 1000), price: p }));
    },
    { label: 'coingecko.range', attempts: 3, baseDelayMs: 3000, maxDelayMs: 12000 }
  );
}

/** Birdeye bulk for fallback. Same shape as CoinGecko output. */
async function fetchBirdeyeRange(
  startSec: number,
  endSec: number,
  type: '1H' | '15m'
): Promise<Array<{ ts: number; price: number }>> {
  if (!_birdeyeKey) return [];
  await birdeyeLimiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.get('https://public-api.birdeye.so/defi/history_price', {
        timeout: 20_000,
        params: {
          address: SOL_MINT,
          address_type: 'token',
          type,
          time_from: startSec,
          time_to: endSec,
        },
        headers: {
          'x-api-key': _birdeyeKey ?? '',
          'x-chain': 'solana',
          accept: 'application/json',
        },
        validateStatus: (s) => (s >= 200 && s < 300) || s === 429,
      });
      if (res.status === 429) {
        _birdeye429Count += 1;
        const e = new Error('birdeye rate limited');
        (e as Error & { response?: { status: number } }).response = { status: 429 };
        throw e;
      }
      const items = (res.data?.data?.items ?? []) as Array<{ unixTime: number; value: number }>;
      return items.map((it) => ({ ts: it.unixTime, price: it.value }));
    },
    { label: 'birdeye.range', attempts: 2, baseDelayMs: 2000 }
  );
}

async function fetchBirdeyeHistorical(hourSec: number): Promise<number | null> {
  if (!_birdeyeKey) return null;
  await birdeyeLimiter.acquire();
  return withRetry(
    async () => {
      const time_from = hourSec - 1800;
      const time_to = hourSec + 1800;
      const res = await axios.get('https://public-api.birdeye.so/defi/history_price', {
        timeout: 10_000,
        params: {
          address: SOL_MINT,
          address_type: 'token',
          type: '1H',
          time_from,
          time_to,
        },
        headers: {
          'x-api-key': _birdeyeKey ?? '',
          'x-chain': 'solana',
          accept: 'application/json',
        },
        validateStatus: (s) => (s >= 200 && s < 300) || s === 429,
      });
      if (res.status === 429) {
        _birdeye429Count += 1;
        const e = new Error('birdeye rate limited');
        (e as Error & { response?: { status: number } }).response = { status: 429 };
        throw e;
      }
      const items = (res.data?.data?.items ?? []) as Array<{ unixTime: number; value: number }>;
      if (items.length === 0) return null;
      // Pick the candle closest to our target hour.
      let best = items[0];
      for (const it of items) {
        if (Math.abs(it.unixTime - hourSec) < Math.abs(best.unixTime - hourSec)) best = it;
      }
      return best.value;
    },
    // 2 attempts only — single-point Birdeye is a fallback, don't waste time.
    { label: 'birdeye.history_price', attempts: 2, baseDelayMs: 2000 }
  );
}

async function fetchJupiterCurrent(): Promise<number | null> {
  await jupLimiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.get('https://lite-api.jup.ag/price/v2', {
        timeout: 10_000,
        params: { ids: SOL_MINT },
      });
      const v = res.data?.data?.[SOL_MINT]?.price;
      const n = typeof v === 'string' ? parseFloat(v) : (v as number | undefined);
      return n && Number.isFinite(n) ? n : null;
    },
    { label: 'jupiter.price', attempts: 2 }
  );
}
