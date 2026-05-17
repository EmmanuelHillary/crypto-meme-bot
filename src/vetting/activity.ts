/**
 * Swap classifier + activity metrics.
 *
 * Detection logic lives in src/utils/swapDetector.ts (shared with the
 * Phase C webhook receiver). This module:
 *   - drops dust + failed + non-relevant txs
 *   - drops swaps whose non-SOL leg is a stablecoin / SOL-staking derivative
 *     (these are cash movements, not trading positions — see stablecoins.ts)
 *   - converts each surviving tx into a normalized Swap (BUY or SELL)
 *   - computes activity metrics (totalSwaps, uniqueTokens, avg hold time)
 *
 * The Swap shape is the canonical input to the PnL calculator.
 */

import type { HeliusEnhancedTx } from '../utils/helius';
import { detectSwap, isDustOrIrrelevant } from '../utils/swapDetector';
import { isStablecoinOrCashEquivalent } from '../utils/stablecoins';
import { logger } from '../utils/logger';

export interface Swap {
  signature: string;
  walletAddress: string;
  action: 'BUY' | 'SELL'; // BUY = SOL out + token in.  SELL = SOL in + token out.
  tokenMint: string;
  /** Absolute SOL amount (positive). */
  solAmount: number;
  /** Absolute token amount in human units (decimals applied). */
  tokenAmount: number;
  blockTime: number; // unix seconds
  slot: number;
  source?: string; // JUPITER, RAYDIUM, OKX_DEX_ROUTER, PUMP_FUN, ...
}

export interface ActivityMetrics {
  totalSwaps: number;
  uniqueTokens: number;
  averageHoldMinutes: number | null; // null if no closed positions
  closedPositions: number;
}

export interface ClassifyResult {
  /** Real meme-coin trades — fed into PnL + activity + report. */
  swaps: Swap[];
  /**
   * Cash movements (SOL ↔ stablecoin / liquid SOL stake). Excluded from PnL
   * and activity. Surfaced separately so `vet --debug` can show them.
   */
  cashMovements: Swap[];
}

/**
 * Filter and normalize an enhanced-tx list. Returns trading swaps and
 * cash movements separately; both arrays are sorted oldest-first.
 */
export function classifySwaps(txs: HeliusEnhancedTx[], wallet: string): ClassifyResult {
  const swaps: Swap[] = [];
  const cashMovements: Swap[] = [];

  for (const tx of txs) {
    if (isDustOrIrrelevant(tx, wallet)) continue;
    if (typeof tx.timestamp !== 'number' || typeof tx.slot !== 'number') continue;

    const det = detectSwap(tx, wallet);
    if (!det.isSwap || det.tokenMint === null) continue;

    // Direction by sign:
    //   solDelta < 0 (spent SOL)  AND tokenDelta > 0 (got tokens) → BUY
    //   solDelta > 0 (got SOL)    AND tokenDelta < 0 (gave tokens) → SELL
    const solOut = det.solDelta < 0;
    const tokenIn = det.tokenDelta > 0;
    if (solOut !== tokenIn) continue; // both sides of the swap must oppose

    const swap: Swap = {
      signature: tx.signature,
      walletAddress: wallet,
      action: solOut ? 'BUY' : 'SELL',
      tokenMint: det.tokenMint,
      solAmount: Math.abs(det.solDelta),
      tokenAmount: Math.abs(det.tokenDelta),
      blockTime: tx.timestamp,
      slot: tx.slot,
      source: det.source ?? tx.source,
    };

    // Bucket cash movements separately so they don't pollute PnL.
    if (isStablecoinOrCashEquivalent(det.tokenMint)) {
      cashMovements.push(swap);
    } else {
      swaps.push(swap);
    }
  }

  swaps.sort((a, b) => a.blockTime - b.blockTime); // oldest-first
  cashMovements.sort((a, b) => a.blockTime - b.blockTime);

  if (cashMovements.length > 0) {
    logger.info('classifySwaps: filtered cash movements', {
      wallet,
      trading: swaps.length,
      cashMovements: cashMovements.length,
    });
  }

  return { swaps, cashMovements };
}

/**
 * Compute activity metrics from a list of normalized swaps.
 */
export function computeActivity(swaps: Swap[]): ActivityMetrics {
  const totalSwaps = swaps.length;
  const tokens = new Set(swaps.map((s) => s.tokenMint));
  const uniqueTokens = tokens.size;

  // Closed position = wallet has ≥1 buy AND ≥1 sell of the token within window.
  // Hold time = (last sell time) - (first buy time) per token, in minutes.
  let holdSum = 0;
  let closed = 0;
  for (const mint of tokens) {
    const tokenSwaps = swaps.filter((s) => s.tokenMint === mint);
    const buys = tokenSwaps.filter((s) => s.action === 'BUY');
    const sells = tokenSwaps.filter((s) => s.action === 'SELL');
    if (buys.length === 0 || sells.length === 0) continue;
    const firstBuy = buys.reduce(
      (min, s) => (s.blockTime < min ? s.blockTime : min),
      buys[0].blockTime
    );
    const lastSell = sells.reduce(
      (max, s) => (s.blockTime > max ? s.blockTime : max),
      sells[0].blockTime
    );
    const minutes = Math.max(0, (lastSell - firstBuy) / 60);
    holdSum += minutes;
    closed += 1;
  }

  return {
    totalSwaps,
    uniqueTokens,
    averageHoldMinutes: closed > 0 ? holdSum / closed : null,
    closedPositions: closed,
  };
}
