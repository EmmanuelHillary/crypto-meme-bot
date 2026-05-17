/**
 * Sniper detection.
 *
 * For each unique token the wallet bought, compare the *wallet's first BUY slot*
 * against the *mint's creation slot*. If the difference is within
 * `slotToleranceForLaunchBuy` (per vetting config), flag as a sniper buy.
 *
 * Mint creation slots are looked up via Helius `getSignaturesForAddress`
 * on the mint, walking back to the oldest signature. Cached indefinitely
 * in `mint_creation_cache` since this value is immutable per mint.
 *
 * Output:
 *   - count of tokens flagged as sniper buys
 *   - sniper buy fraction = sniper buys / total unique tokens
 *   - per-token slot diffs (for debug mode)
 */

import { getDb } from '../db';
import { getHelius } from '../utils/helius';
import { logger } from '../utils/logger';
import type { Swap } from './activity';

export interface SniperResult {
  totalUniqueTokens: number;
  sniperBuyCount: number;
  sniperBuyPct: number; // 0..1
  /** When detection failed for many tokens, the pct may be misleading. */
  unresolvedTokens: number;
  perToken: Array<{
    mint: string;
    walletFirstBuySlot: number;
    mintCreationSlot: number | null;
    slotDiff: number | null;
    isSniper: boolean;
  }>;
}

interface CacheRow {
  mint: string;
  creation_slot: number;
  fetched_at: number;
}

export async function detectSniperBuys(
  swaps: Swap[],
  opts: { slotToleranceForLaunchBuy: number }
): Promise<SniperResult> {
  // Bucket buys by mint, keep earliest slot.
  const firstBuySlot = new Map<string, number>();
  for (const s of swaps) {
    if (s.action !== 'BUY') continue;
    const cur = firstBuySlot.get(s.tokenMint);
    if (cur === undefined || s.slot < cur) firstBuySlot.set(s.tokenMint, s.slot);
  }

  const perToken: SniperResult['perToken'] = [];
  let sniperCount = 0;
  let unresolved = 0;

  for (const [mint, buySlot] of firstBuySlot.entries()) {
    const mintSlot = await getMintCreationSlot(mint);
    if (mintSlot === null) {
      unresolved += 1;
      perToken.push({
        mint,
        walletFirstBuySlot: buySlot,
        mintCreationSlot: null,
        slotDiff: null,
        isSniper: false,
      });
      continue;
    }
    const diff = buySlot - mintSlot;
    const isSniper = diff >= 0 && diff <= opts.slotToleranceForLaunchBuy;
    if (isSniper) sniperCount += 1;
    perToken.push({
      mint,
      walletFirstBuySlot: buySlot,
      mintCreationSlot: mintSlot,
      slotDiff: diff,
      isSniper,
    });
  }

  const totalUniqueTokens = firstBuySlot.size;
  const sniperBuyPct = totalUniqueTokens > 0 ? sniperCount / totalUniqueTokens : 0;

  return {
    totalUniqueTokens,
    sniperBuyCount: sniperCount,
    sniperBuyPct,
    unresolvedTokens: unresolved,
    perToken,
  };
}

async function getMintCreationSlot(mint: string): Promise<number | null> {
  const db = getDb();
  const cached = db
    .prepare<[string], CacheRow>(
      `SELECT mint, creation_slot, fetched_at FROM mint_creation_cache WHERE mint = ?`
    )
    .get(mint);
  if (cached) return cached.creation_slot;

  try {
    const slot = await getHelius().getMintCreationSlot(mint);
    if (slot !== null) {
      db.prepare(
        `INSERT INTO mint_creation_cache (mint, creation_slot, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT(mint) DO UPDATE SET creation_slot = excluded.creation_slot, fetched_at = excluded.fetched_at`
      ).run(mint, slot, Date.now());
    }
    return slot;
  } catch (err) {
    logger.warn('mint creation slot lookup failed', {
      mint,
      error: (err as Error).message,
    });
    return null;
  }
}
