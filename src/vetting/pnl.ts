/**
 * Realized PnL + win-rate.
 *
 * Methodology (per spec):
 *   - For each unique token traded:
 *       cost basis (SOL) = sum of SOL spent in BUY swaps
 *       proceeds (SOL)    = sum of SOL received in SELL swaps
 *       USD versions      = each leg converted at the historical SOL/USD
 *                           price at that swap's blockTime
 *   - Closed position = token has ≥1 buy AND ≥1 sell within the lookback window.
 *       Realized PnL only counts closed positions; for partial sells, we
 *       prorate the cost basis by the *fraction sold*:
 *           soldFraction = totalSold / (totalBought)
 *           realizedCostUsd = totalBoughtUsd * min(1, soldFraction)
 *           realizedPnlUsd  = totalSoldUsd - realizedCostUsd
 *   - win_rate = closedPositions_with_positive_pnl / closedPositions
 *       N/A (returned as null) if closedPositions < 5.
 *   - biggest_win / biggest_loss are the closed positions with largest
 *     +/- realized PnL USD.
 *
 * Edge cases:
 *   - Wallet sold a token it never bought in window → not counted as closed
 *     (cost basis unknown). It still contributes proceeds for "biggestWin"
 *     consideration only if estimateUnboughtSells=true (off by default).
 *   - SOL/USD price unavailable for a leg → that leg is summed in SOL only;
 *     USD totals get a `confidence: "partial"` marker per token.
 *
 * Returns the per-token breakdown so /vet --debug can show it.
 */

import { getSolUsdAt, prefetchSolPriceRange } from '../metadata/price';
import { logger } from '../utils/logger';
import type { Swap } from './activity';

export interface TokenPnl {
  mint: string;
  buys: number;
  sells: number;
  /** Total SOL spent across BUY legs. */
  costBasisSol: number;
  /** Total SOL received across SELL legs. */
  proceedsSol: number;
  /** USD valuation; null if any leg's price was unknown. */
  costBasisUsd: number | null;
  proceedsUsd: number | null;
  realizedPnlUsd: number | null;
  realizedPnlPct: number | null;
  /** True iff token has both buys and sells in window. */
  isClosed: boolean;
  /** Fraction of bought tokens that were sold (0..1+). */
  soldFraction: number;
}

export interface PnlResult {
  perToken: TokenPnl[];
  realizedPnlUsd: number;
  totalClosed: number;
  /** Closed positions with realized PnL > +per-position breakeven band. */
  wins: number;
  /** Closed positions with realized PnL < -per-position breakeven band. */
  losses: number;
  /** Closed positions whose |realized PnL| sits within the breakeven band. */
  breakevens: number;
  /**
   * Win rate over decisive positions (wins / (wins + losses)). Breakevens
   * are excluded from the denominator so rounding-noise trades don't drag
   * the rate. Null when (wins + losses) < MIN_DECISIVE_FOR_WIN_RATE.
   */
  winRate: number | null;
  biggestWin: { mint: string; pnlUsd: number } | null;
  biggestLoss: { mint: string; pnlUsd: number } | null;
  /** Tokens whose USD figures could not be fully resolved. */
  pricingGaps: number;
}

/**
 * Breakeven band is *percentage-based* on the prorated cost basis, with
 * an absolute floor so we don't call sub-dollar swings "wins".
 *
 * For each closed position:
 *   band = max($5, costBasisUsd * soldFraction * 2%)
 *   pnl  > +band → win
 *   pnl  < -band → loss
 *   else         → breakeven (excluded from win-rate denominator)
 *
 * Why percentage, not a flat dollar amount:
 *   - A +$44 PnL on a $1 cost basis is a real 4400% win — not noise.
 *   - A +$44 PnL on a $10k cost basis is rounding (0.44%) — noise.
 * The $5 absolute floor stops pico-positions from gaming the rate.
 */
const BREAKEVEN_THRESHOLD_PCT = 0.02;
const BREAKEVEN_ABSOLUTE_FLOOR_USD = 5;

/** Minimum (wins + losses) before we report a win rate. */
const MIN_DECISIVE_FOR_WIN_RATE = 5;

/** Compute the breakeven band in USD for a single closed position. */
function breakevenBandUsd(costBasisUsd: number | null, soldFraction: number): number {
  const realizedCost = (costBasisUsd ?? 0) * Math.min(1, soldFraction);
  return Math.max(BREAKEVEN_ABSOLUTE_FLOOR_USD, realizedCost * BREAKEVEN_THRESHOLD_PCT);
}

export async function computePnl(swaps: Swap[]): Promise<PnlResult> {
  // Group swaps by mint
  const byMint = new Map<string, Swap[]>();
  for (const s of swaps) {
    const arr = byMint.get(s.tokenMint) ?? [];
    arr.push(s);
    byMint.set(s.tokenMint, arr);
  }

  // ---- Bulk-prefetch SOL prices for the whole swap window in ONE call ----
  // Without this, a wallet with 200 distinct swap minutes would issue 200
  // sequential price lookups, hammer Birdeye, get 429'd, and stall for
  // minutes per /vet run. CoinGecko returns hourly candles for any range
  // up to 90 days in a single response.
  if (swaps.length > 0) {
    const minSec = swaps[0].blockTime;
    const maxSec = swaps[swaps.length - 1].blockTime;
    try {
      await prefetchSolPriceRange(Math.min(minSec, maxSec), Math.max(minSec, maxSec));
    } catch (err) {
      logger.warn('SOL price prefetch failed; PnL will fall back to single lookups', {
        error: (err as Error).message,
      });
    }
  }

  // Per-swap lookup. Cache is hour-keyed; inside an hour, swaps share a price.
  const priceByHour = new Map<number, number | null>();
  for (const s of swaps) {
    const hour = Math.floor(s.blockTime / 3600) * 3600;
    if (!priceByHour.has(hour)) {
      const p = await getSolUsdAt(s.blockTime);
      priceByHour.set(hour, p);
    }
  }

  const perToken: TokenPnl[] = [];
  let pricingGaps = 0;

  for (const [mint, list] of byMint.entries()) {
    let buys = 0;
    let sells = 0;
    let costSol = 0;
    let proceedsSol = 0;
    let costUsd = 0;
    let proceedsUsd = 0;
    let unknownLeg = false;
    let totalBought = 0; // token units
    let totalSold = 0;

    for (const s of list) {
      const hour = Math.floor(s.blockTime / 3600) * 3600;
      const sp = priceByHour.get(hour);
      const legUsd = sp == null ? null : s.solAmount * sp;
      if (legUsd === null) unknownLeg = true;

      if (s.action === 'BUY') {
        buys += 1;
        costSol += s.solAmount;
        totalBought += s.tokenAmount;
        if (legUsd !== null) costUsd += legUsd;
      } else {
        sells += 1;
        proceedsSol += s.solAmount;
        totalSold += s.tokenAmount;
        if (legUsd !== null) proceedsUsd += legUsd;
      }
    }

    const isClosed = buys > 0 && sells > 0;
    const soldFraction = totalBought > 0 ? totalSold / totalBought : 0;

    let realizedPnlUsd: number | null = null;
    let realizedPnlPct: number | null = null;
    let costBasisUsdOut: number | null = null;
    let proceedsUsdOut: number | null = null;

    if (unknownLeg) {
      pricingGaps += 1;
    } else {
      costBasisUsdOut = costUsd;
      proceedsUsdOut = proceedsUsd;
      if (isClosed) {
        // Prorate cost basis by sold fraction (cap at 1 — partial sells of a
        // larger position shouldn't credit you the cost of unsold inventory).
        const realizedCost = costUsd * Math.min(1, soldFraction);
        realizedPnlUsd = proceedsUsd - realizedCost;
        if (realizedCost > 0) realizedPnlPct = (realizedPnlUsd / realizedCost) * 100;
      }
    }

    perToken.push({
      mint,
      buys,
      sells,
      costBasisSol: costSol,
      proceedsSol,
      costBasisUsd: costBasisUsdOut,
      proceedsUsd: proceedsUsdOut,
      realizedPnlUsd,
      realizedPnlPct,
      isClosed,
      soldFraction,
    });
  }

  // Aggregate
  const closed = perToken.filter((t) => t.isClosed && t.realizedPnlUsd !== null);
  const realizedTotal = closed.reduce((sum, t) => sum + (t.realizedPnlUsd ?? 0), 0);

  // Bucket each closed position by its per-position breakeven band, and
  // simultaneously track the biggest decisive win / loss. Same band rules
  // for both, so we only compute it once per position.
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let biggestWin: { mint: string; pnlUsd: number } | null = null;
  let biggestLoss: { mint: string; pnlUsd: number } | null = null;

  for (const t of closed) {
    const v = t.realizedPnlUsd!;
    const band = breakevenBandUsd(t.costBasisUsd, t.soldFraction);

    if (v > band) {
      wins += 1;
      if (biggestWin === null || v > biggestWin.pnlUsd) {
        biggestWin = { mint: t.mint, pnlUsd: v };
      }
    } else if (v < -band) {
      losses += 1;
      if (biggestLoss === null || v < biggestLoss.pnlUsd) {
        biggestLoss = { mint: t.mint, pnlUsd: v };
      }
    } else {
      breakevens += 1;
    }
  }

  const decisive = wins + losses;
  const winRate = decisive >= MIN_DECISIVE_FOR_WIN_RATE ? wins / decisive : null;

  return {
    perToken,
    realizedPnlUsd: realizedTotal,
    totalClosed: closed.length,
    wins,
    losses,
    breakevens,
    winRate,
    biggestWin,
    biggestLoss,
    pricingGaps,
  };
}
