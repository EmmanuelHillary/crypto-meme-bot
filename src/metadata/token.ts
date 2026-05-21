/**
 * Token metadata lookup with a 5-minute in-process TTL cache.
 *
 * Sources, in order:
 *   1. Birdeye `/defi/token_overview`  -> name, symbol, MC, liquidity, price
 *   2. Jupiter `tokens.jup.ag/token/<mint>`  -> name, symbol fallback (no MC)
 *
 * Returns a TokenInfo with whatever could be filled. Missing fields are null.
 */

import axios from 'axios';
import { RateLimiter } from '../utils/rateLimiter';
import { withRetry } from '../utils/retry';
import { logger } from '../utils/logger';
import type { AppConfig } from '../config';

const birdeyeLimiter = new RateLimiter({ tokensPerSecond: 0.8, burst: 2 });
const jupLimiter = new RateLimiter({ tokensPerSecond: 2, burst: 4 });
// DexScreener allows ~300 req/min on this endpoint; stay well under it.
const dexLimiter = new RateLimiter({ tokensPerSecond: 1, burst: 2 });

let _birdeyeKey: string | null = null;

export function initTokenModule(config: AppConfig): void {
  _birdeyeKey = config.birdeye.apiKey;
}

export interface TokenInfo {
  mint: string;
  name: string | null;
  symbol: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  source: 'birdeye' | 'jupiter' | 'dexscreener' | 'unknown';
}

interface CacheEntry {
  info: TokenInfo;
  cachedAt: number;
}

// Phase C: alerts need fresh metadata. 60s is a balance between freshness
// and avoiding API hammering when many wallets buy the same hot mint in
// quick succession.
const TTL_MS = 60 * 1000;
const cache = new Map<string, CacheEntry>();

export function clearTokenCache(): void {
  cache.clear();
}

export async function getTokenInfo(mint: string): Promise<TokenInfo> {
  const cached = cache.get(mint);
  if (cached && Date.now() - cached.cachedAt < TTL_MS) {
    return cached.info;
  }

  let info: TokenInfo | null = null;

  if (_birdeyeKey) {
    try {
      info = await fetchBirdeye(mint);
    } catch (err) {
      logger.warn('Birdeye token lookup failed', {
        mint,
        error: (err as Error).message,
      });
    }
  }

  if (!info) {
    try {
      info = await fetchJupiter(mint);
    } catch (err) {
      logger.warn('Jupiter token lookup failed', {
        mint,
        error: (err as Error).message,
      });
    }
  }

  // Market cap is the field most likely to be missing: Birdeye omits `mc` on
  // lower plans, and Jupiter never returns it. DexScreener fills MC (plus price
  // and liquidity) with no API key. Only call it when MC is still absent so we
  // don't add a request to every lookup. Without this, the watcher's
  // MC-threshold poller skips the token (it bails on null MC) and the
  // alert MC/liquidity lines render as N/A.
  if (!info || info.marketCapUsd === null) {
    try {
      const dx = await fetchDexScreener(mint);
      if (dx) {
        if (!info) {
          info = {
            mint,
            name: dx.name ?? null,
            symbol: dx.symbol ?? null,
            priceUsd: dx.priceUsd ?? null,
            marketCapUsd: dx.marketCapUsd ?? null,
            liquidityUsd: dx.liquidityUsd ?? null,
            source: 'dexscreener',
          };
        } else {
          // Keep the primary source's fields; only fill the gaps.
          info.marketCapUsd = info.marketCapUsd ?? dx.marketCapUsd ?? null;
          info.priceUsd = info.priceUsd ?? dx.priceUsd ?? null;
          info.liquidityUsd = info.liquidityUsd ?? dx.liquidityUsd ?? null;
          info.name = info.name ?? dx.name ?? null;
          info.symbol = info.symbol ?? dx.symbol ?? null;
        }
      }
    } catch (err) {
      logger.warn('DexScreener token lookup failed', {
        mint,
        error: (err as Error).message,
      });
    }
  }

  if (!info) {
    info = {
      mint,
      name: null,
      symbol: null,
      priceUsd: null,
      marketCapUsd: null,
      liquidityUsd: null,
      source: 'unknown',
    };
  }

  cache.set(mint, { info, cachedAt: Date.now() });
  return info;
}

async function fetchBirdeye(mint: string): Promise<TokenInfo | null> {
  if (!_birdeyeKey) return null;
  await birdeyeLimiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.get('https://public-api.birdeye.so/defi/token_overview', {
        timeout: 10_000,
        params: { address: mint },
        headers: {
          'x-api-key': _birdeyeKey ?? '',
          'x-chain': 'solana',
          accept: 'application/json',
        },
      });
      const d = res.data?.data;
      if (!d) return null;
      return {
        mint,
        name: d.name ?? null,
        symbol: d.symbol ?? null,
        priceUsd: typeof d.price === 'number' ? d.price : null,
        marketCapUsd: typeof d.mc === 'number' ? d.mc : (typeof d.realMc === 'number' ? d.realMc : null),
        liquidityUsd: typeof d.liquidity === 'number' ? d.liquidity : null,
        source: 'birdeye' as const,
      };
    },
    { label: 'birdeye.token_overview' }
  );
}

async function fetchJupiter(mint: string): Promise<TokenInfo | null> {
  await jupLimiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.get(`https://tokens.jup.ag/token/${mint}`, {
        timeout: 10_000,
        validateStatus: (s) => s === 200 || s === 404,
      });
      if (res.status === 404) return null;
      const d = res.data;
      if (!d) return null;
      return {
        mint,
        name: d.name ?? null,
        symbol: d.symbol ?? null,
        priceUsd: null,
        marketCapUsd: null,
        liquidityUsd: null,
        source: 'jupiter' as const,
      };
    },
    { label: 'jupiter.token' }
  );
}

/**
 * DexScreener — keyless market-cap / price / liquidity source. Returns the
 * fields it can fill; the caller merges them into whatever Birdeye/Jupiter
 * already produced. A mint can trade in many pools, so we use the pair with
 * the deepest USD liquidity as the most representative price + market cap.
 *
 * Note: DexScreener returns several numbers (priceUsd) as strings; coerce them.
 * `marketCap` is the circulating-supply MC; `fdv` (fully-diluted) is a sane
 * fallback when marketCap is absent — common for fresh meme launches.
 */
async function fetchDexScreener(mint: string): Promise<Partial<TokenInfo> | null> {
  await dexLimiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.get(
        `https://api.dexscreener.com/latest/dex/tokens/${mint}`,
        {
          timeout: 10_000,
          validateStatus: (s) => s === 200 || s === 404,
        }
      );
      if (res.status === 404) return null;
      const pairs = res.data?.pairs;
      if (!Array.isArray(pairs) || pairs.length === 0) return null;

      const solPairs = pairs.filter((p) => p && p.chainId === 'solana');
      const candidates = solPairs.length > 0 ? solPairs : pairs;
      const best = candidates
        .slice()
        .sort((a, b) => (b?.liquidity?.usd ?? 0) - (a?.liquidity?.usd ?? 0))[0];
      if (!best) return null;

      const price = best.priceUsd != null ? Number(best.priceUsd) : null;
      const mc =
        typeof best.marketCap === 'number'
          ? best.marketCap
          : typeof best.fdv === 'number'
            ? best.fdv
            : null;
      const liq =
        typeof best.liquidity?.usd === 'number' ? best.liquidity.usd : null;

      return {
        name: best.baseToken?.name ?? null,
        symbol: best.baseToken?.symbol ?? null,
        priceUsd: price !== null && Number.isFinite(price) ? price : null,
        marketCapUsd: mc,
        liquidityUsd: liq,
        source: 'dexscreener' as const,
      };
    },
    { label: 'dexscreener.tokens' }
  );
}
