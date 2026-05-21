/**
 * Helius webhook payload parser.
 *
 * Phase C: emit NormalizedSwap[] for trader-wallet alerts.
 * Phase D: also emit NormalizedReceipt[] for KOL coordination.
 *
 * The parser doesn't know wallet categories — it surfaces both shapes for
 * every (tx, tracked-wallet) pair that survives filters. The dispatcher
 * (alerts.ts) decides what to fire based on each wallet's category:
 *   - trader: fires on BUY/SELL swaps; ignores receipts
 *   - KOL   : fires on SELL swaps + receipts; suppresses BUYs
 */

import type { HeliusEnhancedTx } from '../utils/helius';
import { detectSwap, isDustOrIrrelevant, detectTokenReceipt } from '../utils/swapDetector';
import { isStablecoinOrCashEquivalent } from '../utils/stablecoins';

export interface NormalizedSwap {
  signature: string;
  walletAddress: string;
  action: 'BUY' | 'SELL';
  tokenMint: string;
  solAmount: number;
  tokenAmount: number;
  blockTime: number;
  slot: number;
  source?: string;
}

export interface NormalizedReceipt {
  signature: string;
  walletAddress: string;
  tokenMint: string;
  tokenAmount: number;
  fromAddress: string | null;
  blockTime: number;
  slot: number;
}

export interface ParseResult {
  swaps: NormalizedSwap[];
  receipts: NormalizedReceipt[];
}

/**
 * Parse a Helius enhanced-tx payload.
 *
 * For each transaction we find every tracked wallet involved (via feePayer
 * or accountData[]) and try to classify the wallet's activity as either a
 * swap or a receipt. The same wallet in the same tx can only produce one
 * of those — a swap is mutually exclusive with a receipt (a receipt
 * requires zero outbound SOL above fees).
 */
export function parseHeliusBatch(
  payload: HeliusEnhancedTx[],
  trackedAddresses: Set<string>,
  ignoredMints: ReadonlySet<string>
): ParseResult {
  const out: ParseResult = { swaps: [], receipts: [] };
  if (!Array.isArray(payload) || trackedAddresses.size === 0) return out;

  for (const tx of payload) {
    if (typeof tx.timestamp !== 'number' || typeof tx.slot !== 'number') continue;

    const involved = new Set<string>();
    if (tx.feePayer && trackedAddresses.has(tx.feePayer)) involved.add(tx.feePayer);
    for (const ad of tx.accountData ?? []) {
      if (trackedAddresses.has(ad.account)) involved.add(ad.account);
    }
    if (involved.size === 0) continue;

    for (const wallet of involved) {
      if (isDustOrIrrelevant(tx, wallet)) continue;

      // ----- Try swap first -----
      const det = detectSwap(tx, wallet);
      if (det.isSwap && det.tokenMint !== null) {
        if (isStablecoinOrCashEquivalent(det.tokenMint)) continue;

        const solOut = det.solDelta < 0;
        const tokenIn = det.tokenDelta > 0;
        if (solOut !== tokenIn) continue;

        out.swaps.push({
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
        continue;
      }

      // ----- Not a swap → try receipt -----
      const r = detectTokenReceipt(tx, wallet, ignoredMints);
      if (!r.isReceipt || r.tokenMint === null) continue;
      if (isStablecoinOrCashEquivalent(r.tokenMint)) continue;

      out.receipts.push({
        signature: tx.signature,
        walletAddress: wallet,
        tokenMint: r.tokenMint,
        tokenAmount: r.tokenAmount,
        fromAddress: r.fromAddress,
        blockTime: tx.timestamp,
        slot: tx.slot,
      });
    }
  }

  return out;
}
