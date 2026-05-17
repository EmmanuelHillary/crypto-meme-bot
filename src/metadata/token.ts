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
  source: 'birdeye' | 'jupiter' | 'unknown';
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
