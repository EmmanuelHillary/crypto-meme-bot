/**
 * Funding-source trace.
 *
 * Goal: identify whether the wallet was funded by a known CEX, directly or
 * within `maxHops` hops.
 *
 * Procedure:
 *   1. Walk the wallet's signature history backwards in time to its earliest
 *      *incoming* SOL transfer (excluding swaps the wallet performed).
 *   2. Identify the sender. If that sender's address is in cex-addresses.json,
 *      we're done: report "Funded by <name> (direct)".
 *   3. Otherwise recurse: trace the sender's first incoming SOL transfer.
 *      Stop after maxHops or when we hit a CEX.
 *
 * Notes:
 *   - We use the RPC `getSignaturesForAddress` + Helius enhanced parser to
 *     identify the sender of an incoming SOL transfer. This is cheaper than
 *     decoding raw instructions ourselves.
 *   - Some wallets are funded via SPL transfers (e.g. USDC) before the first
 *     SOL came in. We currently only follow SOL — future improvement could
 *     trace any first incoming transfer regardless of asset.
 */

import { getHelius, type HeliusEnhancedTx } from '../utils/helius';
import { logger } from '../utils/logger';
import { isDustOrIrrelevant } from '../utils/swapDetector';
import type { CexAddress } from '../config';

export interface FundingResult {
  ok: boolean; // true if traced to a known CEX OR known-empty wallet (no funding found)
  description: string; // human text shown in the report
  cexName: string | null;
  hops: number; // number of intermediate wallets between target and CEX
  /** When informational mode is on, we still report PASS even if untraced. */
  passInformational: boolean;
}

interface TraceOpts {
  maxHops: number;
  cexList: CexAddress[];
  treatAsInformational: boolean;
}

export async function traceFunding(
  walletAddress: string,
  opts: TraceOpts
): Promise<FundingResult> {
  const cexMap = new Map<string, string>();
  for (const c of opts.cexList) cexMap.set(c.address, c.name);

  let current = walletAddress;
  let hops = 0;
  const visited = new Set<string>([walletAddress]);

  for (let i = 0; i <= opts.maxHops; i++) {
    const sender = await firstIncomingSenderOf(current);
    if (!sender) {
      // No incoming transfers found at all — wallet may have been funded
      // via SPL only, or by an airdrop-style program account.
      return {
        ok: false,
        description: `No incoming SOL transfer found in available history`,
        cexName: null,
        hops,
        passInformational: opts.treatAsInformational,
      };
    }

    const cexName = cexMap.get(sender);
    if (cexName) {
      const desc = hops === 0 ? `${cexName} (direct)` : `${cexName} (${hops} hop${hops === 1 ? '' : 's'})`;
      return {
        ok: true,
        description: desc,
        cexName,
        hops,
        passInformational: true,
      };
    }

    if (visited.has(sender)) {
      // Cycle — stop and report.
      return {
        ok: false,
        description: `Funding trace cycled at hop ${hops}`,
        cexName: null,
        hops,
        passInformational: opts.treatAsInformational,
      };
    }
    visited.add(sender);
    current = sender;
    hops += 1;
  }

  return {
    ok: false,
    description: `Untraced after ${opts.maxHops} hop${opts.maxHops === 1 ? '' : 's'}`,
    cexName: null,
    hops: opts.maxHops,
    passInformational: opts.treatAsInformational,
  };
}

/**
 * Find the address that sent the *first* SOL transfer into `wallet`.
 *
 * Implementation: pull the oldest pages of signatures, parse them, and pick
 * the earliest tx where wallet's nativeBalanceChange > 0 with a counterparty
 * that has nativeBalanceChange < 0. Skip self-funded swaps.
 */
async function firstIncomingSenderOf(wallet: string): Promise<string | null> {
  const helius = getHelius();

  // Walk back to the oldest signatures by paging without `until`.
  let before: string | undefined = undefined;
  let oldestPage: HeliusEnhancedTx[] | null = null;

  for (let page = 0; page < 5; page++) {
    const txs = await helius.getEnhancedTransactions(wallet, { before, limit: 100 });
    if (txs.length === 0) break;
    oldestPage = txs;
    if (txs.length < 100) break;
    before = txs[txs.length - 1].signature;
  }

  if (!oldestPage || oldestPage.length === 0) return null;

  // oldestPage is newest-first within the last page; iterate from the end (oldest).
  for (let i = oldestPage.length - 1; i >= 0; i--) {
    const tx = oldestPage[i];
    if (isDustOrIrrelevant(tx, wallet)) continue;

    const acct = (tx.accountData ?? []).find((a) => a.account === wallet);
    if (!acct) continue;
    if ((acct.nativeBalanceChange ?? 0) <= 0) continue;

    // Find the counterparty with the largest negative native delta.
    let bestSender: string | null = null;
    let bestNeg = 0;
    for (const a of tx.accountData ?? []) {
      if (a.account === wallet) continue;
      const d = a.nativeBalanceChange ?? 0;
      if (d < bestNeg) {
        bestNeg = d;
        bestSender = a.account;
      }
    }
    if (bestSender) return bestSender;

    // Fallback: parse the nativeTransfers list if accountData didn't help.
    for (const nt of tx.nativeTransfers ?? []) {
      if (nt.toUserAccount === wallet && nt.amount > 0) return nt.fromUserAccount;
    }
  }

  logger.debug('No incoming SOL transfer found in fetched window', { wallet });
  return null;
}
