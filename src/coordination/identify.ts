/**
 * /identifykol — KOL fingerprint check.
 *
 * Pulls the wallet's last 30 days of enhanced transactions (re-using the
 * Phase B fetcher cache), classifies each tx as either:
 *   - SWAP (the wallet spent SOL for tokens)
 *   - RECEIPT (token came in without a SOL spend)
 *   - OTHER (sold / dust / non-token)
 *
 * Then computes:
 *   didnt_buy_pct = unique tokens received-only / total unique tokens
 *
 * Verdict bands (per spec):
 *   >  60%  →  likely KOL / allocation wallet
 *   30–60%  →  suspicious — possible alt-wallet operator
 *   <  30%  →  genuine trader
 */

import { fetchWalletTransactions } from '../vetting/fetcher';
import { detectSwap, detectTokenReceipt, isDustOrIrrelevant } from '../utils/swapDetector';
import { isStablecoinOrCashEquivalent } from '../utils/stablecoins';
import { assertValidAddress } from '../utils/solana';
import { getTokenInfo } from '../metadata/token';
import type { AppConfig } from '../config';
import type { IdentifyKolReport } from '../telegram/formatters';
import { logger } from '../utils/logger';

export async function identifyKol(
  walletAddress: string,
  config: AppConfig
): Promise<IdentifyKolReport> {
  assertValidAddress(walletAddress, 'wallet address');

  const ignored = new Set(config.ignoredTokens.map((t) => t.mint));
  // Re-use Phase B's 30-day window default (same as vetting lookback).
  const fetch = await fetchWalletTransactions(walletAddress, {
    lookbackDays: config.vetting.lookbackDays,
  });

  const tokensBought = new Set<string>();
  const tokensReceivedOnly = new Set<string>();
  const sampleReceipts: Array<{ mint: string; amount: number }> = [];

  for (const tx of fetch.transactions) {
    if (isDustOrIrrelevant(tx, walletAddress)) continue;

    const det = detectSwap(tx, walletAddress);
    if (det.isSwap && det.tokenMint && !isStablecoinOrCashEquivalent(det.tokenMint)) {
      const solOut = det.solDelta < 0;
      const tokenIn = det.tokenDelta > 0;
      // Only BUY swaps count toward "bought it". A SELL of an allocation
      // doesn't change the verdict.
      if (solOut && tokenIn) {
        tokensBought.add(det.tokenMint);
      }
      continue;
    }

    const r = detectTokenReceipt(tx, walletAddress, ignored);
    if (
      r.isReceipt &&
      r.tokenMint &&
      !isStablecoinOrCashEquivalent(r.tokenMint)
    ) {
      tokensReceivedOnly.add(r.tokenMint);
      if (sampleReceipts.length < 10) {
        sampleReceipts.push({ mint: r.tokenMint, amount: r.tokenAmount });
      }
    }
  }

  // A token that was both received AND later bought belongs to the bought
  // set (the wallet validated the position with their own capital).
  for (const mint of tokensBought) tokensReceivedOnly.delete(mint);

  const swapTokenCount = tokensBought.size;
  const didntBuyCount = tokensReceivedOnly.size;
  const totalUniqueTokens = swapTokenCount + didntBuyCount;
  const didntBuyPct = totalUniqueTokens === 0 ? 0 : didntBuyCount / totalUniqueTokens;

  let verdict: IdentifyKolReport['verdict'];
  if (didntBuyPct > 0.6) verdict = 'kol';
  else if (didntBuyPct >= 0.3) verdict = 'suspicious';
  else verdict = 'trader';

  // Resolve symbols for the sample receipts so the report reads nicely.
  const samples: IdentifyKolReport['recentReceiptSamples'] = [];
  for (const s of sampleReceipts.slice(0, 5)) {
    try {
      const info = await getTokenInfo(s.mint);
      samples.push({ symbol: info.symbol, amount: s.amount });
    } catch {
      samples.push({ symbol: null, amount: s.amount });
    }
  }

  logger.info('identifyKol', {
    wallet: walletAddress.slice(0, 8),
    totalUniqueTokens,
    didntBuyCount,
    didntBuyPct: didntBuyPct.toFixed(3),
    verdict,
  });

  return {
    walletAddress,
    totalUniqueTokens,
    didntBuyCount,
    didntBuyPct,
    swapTokenCount,
    recentReceiptSamples: samples,
    verdict,
  };
}
