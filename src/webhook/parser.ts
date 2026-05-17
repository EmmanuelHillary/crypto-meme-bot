/**
 * Helius webhook payload parser.
 *
 * One enhanced-transaction payload from Helius can touch multiple tracked
 * wallets simultaneously (e.g. a wallet ramps via Jupiter, another wallet
 * receives a tip). For each tx + tracked-wallet pair we run the SAME
 * `detectSwap` + dust + stablecoin filters that vetting uses, then emit a
 * canonical NormalizedSwap that the alert dispatcher consumes.
 *
 * Returning NormalizedSwap[] (not throwing on bad input) keeps the
 * receiver loop simple.
 */

import type { HeliusEnhancedTx } from '../utils/helius';
import { detectSwap, isDustOrIrrelevant } from '../utils/swapDetector';
import { isStablecoinOrCashEquivalent } from '../utils/stablecoins';

export interface NormalizedSwap {
  signature: string;
  walletAddress: string;
  action: 'BUY' | 'SELL';
  tokenMint: string;
  /** Absolute SOL amount of the swap leg (positive). */
  solAmount: number;
  /** Absolute token amount (human units). */
  tokenAmount: number;
  blockTime: number; // unix seconds
  slot: number;
  source?: string; // JUPITER, RAYDIUM, OKX_DEX_ROUTER, PUMP_FUN, ...
}

/**
 * Parse a payload (array of enhanced txs) and emit one NormalizedSwap per
 * (tx, tracked-wallet) pair that survives all filters.
 */
export function parseHeliusBatch(
  payload: HeliusEnhancedTx[],
  trackedAddresses: Set<string>
): NormalizedSwap[] {
  const out: NormalizedSwap[] = [];
  if (!Array.isArray(payload)) return out;
  if (trackedAddresses.size === 0) return out;

  for (const tx of payload) {
    if (typeof tx.timestamp !== 'number' || typeof tx.slot !== 'number') continue;

    // Which tracked wallets appear in this tx? `feePayer` is the most
    // common signer, but the swap could also fire from an accountData entry.
    const involved = new Set<string>();
    if (tx.feePayer && trackedAddresses.has(tx.feePayer)) involved.add(tx.feePayer);
    for (const ad of tx.accountData ?? []) {
      if (trackedAddresses.has(ad.account)) involved.add(ad.account);
    }
    if (involved.size === 0) continue;

    for (const wallet of involved) {
      if (isDustOrIrrelevant(tx, wallet)) continue;

      const det = detectSwap(tx, wallet);
      if (!det.isSwap || det.tokenMint === null) continue;

      // Stablecoin parking is not a trading position.
      if (isStablecoinOrCashEquivalent(det.tokenMint)) continue;

      const solOut = det.solDelta < 0;
      const tokenIn = det.tokenDelta > 0;
      if (solOut !== tokenIn) continue; // not a clean swap

      out.push({
        signature: tx.signature,
        walletAddress: wallet,
        action: solOut ? 'BUY' : 'SELL',
        tokenMint: det.tokenMint,
        solAmount: Math.abs(det.solDelta),
        tokenAmount: Math.abs(det.tokenDelta),
        blockTime: tx.timestamp,
        slot: tx.slot,
        source: det.source ?? tx.source,
      });
    }
  }

  return out;
}
