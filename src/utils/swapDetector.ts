/**
 * Swap detection + dust filter — shared by vetting and webhook paths.
 *
 * BACKGROUND (test wallet F5jWYuiDLTiaLYa54D88YbpXgEsA6NKHzWy4SN4bMYjt):
 *   - Helius does NOT set tx.type = "SWAP" reliably. Of three real swap routes
 *     observed (JUPITER, OKX_DEX_ROUTER, PUMP_FUN), only Jupiter set type=SWAP
 *     with `events.swap` populated. OKX and Pump.fun arrive as type=UNKNOWN
 *     or similar, but their `tokenTransfers` array clearly shows the swap.
 *   - Many wallets receive massive volumes of address-poisoning dust:
 *     SYSTEM_PROGRAM TRANSFERs of < 0.001 SOL with no token activity. They
 *     must be dropped before they consume processing budget.
 *
 * Two functions live here:
 *
 *   detectSwap(tx, wallet)
 *     - Path 1: trust events.swap if present (Jupiter, etc.)
 *     - Path 2: derive from tokenTransfers (OKX, Pump.fun, any DEX Helius
 *       doesn't pre-parse). Wrapped-SOL transfers count toward the SOL leg.
 *     Returns signed deltas; callers convert to BUY/SELL by sign.
 *
 *   isDustOrIrrelevant(tx, wallet)
 *     - Drops failed txs, COMPRESSED_NFT_MINT spam, and SYSTEM_PROGRAM
 *       transfers under 0.001 SOL with no token activity.
 */

import type { HeliusEnhancedTx } from './helius';
import { SOL_MINT, LAMPORTS_PER_SOL } from './solana';

export interface SwapDetection {
  isSwap: boolean;
  /** Signed: positive = wallet received SOL (a SELL), negative = wallet spent SOL (a BUY). */
  solDelta: number;
  /** The non-SOL SPL token mint, or null if not a swap. */
  tokenMint: string | null;
  /** Signed: positive = wallet gained tokens, negative = lost. */
  tokenDelta: number;
  /** Where Helius's metadata indicates this came from, if known (JUPITER, RAYDIUM, ...). */
  source?: string;
}

const NOT_A_SWAP: SwapDetection = {
  isSwap: false,
  solDelta: 0,
  tokenMint: null,
  tokenDelta: 0,
};

export function detectSwap(tx: HeliusEnhancedTx, walletAddress: string): SwapDetection {
  // ---------------------------------------------------------------
  // Path 1: events.swap (Jupiter and any DEX Helius pre-parsed)
  // ---------------------------------------------------------------
  const ev = tx.events?.swap;
  if (ev) {
    const nativeIn =
      ev.nativeInput?.account === walletAddress
        ? Number(ev.nativeInput.amount) / LAMPORTS_PER_SOL
        : 0;
    const nativeOut =
      ev.nativeOutput?.account === walletAddress
        ? Number(ev.nativeOutput.amount) / LAMPORTS_PER_SOL
        : 0;
    const solDelta = nativeOut - nativeIn; // received - spent

    let tokenMint: string | null = null;
    let tokenDelta = 0;

    for (const t of ev.tokenInputs ?? []) {
      if (t.userAccount !== walletAddress) continue;
      if (t.mint === SOL_MINT) continue;
      tokenMint = t.mint;
      const dec = t.rawTokenAmount?.decimals ?? 0;
      const raw = t.rawTokenAmount?.tokenAmount ?? '0';
      tokenDelta -= Number(raw) / Math.pow(10, dec);
    }
    for (const t of ev.tokenOutputs ?? []) {
      if (t.userAccount !== walletAddress) continue;
      if (t.mint === SOL_MINT) continue;
      tokenMint = t.mint;
      const dec = t.rawTokenAmount?.decimals ?? 0;
      const raw = t.rawTokenAmount?.tokenAmount ?? '0';
      tokenDelta += Number(raw) / Math.pow(10, dec);
    }

    return {
      isSwap: tokenMint !== null && Math.abs(tokenDelta) > 0,
      solDelta,
      tokenMint,
      tokenDelta,
      source: tx.source,
    };
  }

  // ---------------------------------------------------------------
  // Path 2: tokenTransfers fallback (OKX, Pump.fun, Raydium when not parsed)
  // ---------------------------------------------------------------
  const transfers = tx.tokenTransfers ?? [];
  if (transfers.length === 0) {
    // Some routes (Pump.fun bonding curve) settle the SOL side via
    // nativeTransfers rather than wrapped SOL. Try that as a last resort.
    return detectFromNativeTransfers(tx, walletAddress);
  }

  let solIn = 0;
  let solOut = 0;
  let tokenIn = 0;
  let tokenOut = 0;
  let tokenMint: string | null = null;

  for (const t of transfers) {
    const amt = Number(t.tokenAmount ?? 0);
    if (!Number.isFinite(amt) || amt === 0) continue;
    if (t.mint === SOL_MINT) {
      if (t.toUserAccount === walletAddress) solIn += amt;
      if (t.fromUserAccount === walletAddress) solOut += amt;
    } else {
      // Track only the non-SOL token the wallet is actually trading.
      if (t.toUserAccount === walletAddress) {
        tokenIn += amt;
        tokenMint = t.mint;
      }
      if (t.fromUserAccount === walletAddress) {
        tokenOut += amt;
        tokenMint = t.mint;
      }
    }
  }

  // If wrapped SOL didn't move but there's a token leg, also check native SOL
  // (Pump.fun pattern: native SOL out, SPL token in).
  let solDelta = solIn - solOut;
  if (solDelta === 0 && tokenMint !== null) {
    const native = nativeSolDeltaForWallet(tx, walletAddress);
    if (Math.abs(native) > 1e-9) solDelta = native;
  }

  const tokenDelta = tokenIn - tokenOut;
  const hasSolMovement = Math.abs(solDelta) > 1e-9;
  const hasTokenMovement = tokenMint !== null && Math.abs(tokenDelta) > 0;

  return {
    isSwap: hasSolMovement && hasTokenMovement,
    solDelta,
    tokenMint,
    tokenDelta,
    source: tx.source,
  };
}

/**
 * Last-resort path: derive the swap from nativeTransfers when neither
 * events.swap nor tokenTransfers populated the SOL side. Rare but happens.
 */
function detectFromNativeTransfers(tx: HeliusEnhancedTx, wallet: string): SwapDetection {
  const native = nativeSolDeltaForWallet(tx, wallet);
  if (Math.abs(native) < 1e-9) return NOT_A_SWAP;
  // Without tokenTransfers, we have no token leg to attach. Treat as not-a-swap
  // (could be a plain SOL movement). Be conservative.
  return NOT_A_SWAP;
}

function nativeSolDeltaForWallet(tx: HeliusEnhancedTx, wallet: string): number {
  // Prefer accountData (already net of fee accounting); fall back to
  // nativeTransfers if accountData is missing.
  const acct = (tx.accountData ?? []).find((a) => a.account === wallet);
  if (acct && typeof acct.nativeBalanceChange === 'number') {
    const fee = tx.feePayer === wallet ? (tx.fee ?? 0) : 0;
    return (acct.nativeBalanceChange + fee) / LAMPORTS_PER_SOL;
  }
  let net = 0;
  for (const nt of tx.nativeTransfers ?? []) {
    if (nt.toUserAccount === wallet) net += nt.amount;
    if (nt.fromUserAccount === wallet) net -= nt.amount;
  }
  return net / LAMPORTS_PER_SOL;
}

// ---------------------------------------------------------------------------
// Token receipt detection (Phase D — KOL coordination)
// ---------------------------------------------------------------------------

export interface TokenReceipt {
  isReceipt: boolean;
  tokenMint: string | null;
  tokenAmount: number;
  fromAddress: string | null;
}

/**
 * A "receipt" is a non-swap incoming SPL token transfer.
 * KOL coordination detection runs on these.
 *
 * Conditions:
 *   1. The wallet did not spend SOL meaningfully in this tx (only fees).
 *   2. tokenTransfers has at least one entry where toUserAccount === wallet
 *      AND mint is not SOL / wrapped SOL / a stablecoin.
 *   3. The wallet did not send any SPL tokens out (else it's a swap-like).
 *
 * The caller provides the ignored-mints set (stablecoins are excluded by
 * the dedicated stablecoins module; this set is for airdrop / dust mints
 * config'd at the project level).
 */
export function detectTokenReceipt(
  tx: HeliusEnhancedTx,
  walletAddress: string,
  ignoredMints: ReadonlySet<string>
): TokenReceipt {
  // Step 1: did the wallet spend SOL?  Anything more than ~fee = not a receipt.
  const acct = (tx.accountData ?? []).find((a) => a.account === walletAddress);
  if (acct) {
    const fee = tx.feePayer === walletAddress ? (tx.fee ?? 0) : 0;
    // Net SOL out (positive = SOL paid above the fee).
    const netOutLamports = -(acct.nativeBalanceChange ?? 0) - fee;
    if (netOutLamports > 10_000) {
      // > 0.00001 SOL above the fee = treated as a paid leg, not a free receipt.
      return NOT_A_RECEIPT;
    }
  }

  // Step 2: scan tokenTransfers for incoming non-ignored SPL tokens.
  const transfers = tx.tokenTransfers ?? [];
  let chosenMint: string | null = null;
  let chosenAmount = 0;
  let chosenFrom: string | null = null;
  let outboundTokens = false;

  for (const t of transfers) {
    if (t.mint === SOL_MINT) continue;
    if (ignoredMints.has(t.mint)) continue;
    const amt = Number(t.tokenAmount ?? 0);
    if (!Number.isFinite(amt) || amt === 0) continue;

    if (t.toUserAccount === walletAddress) {
      // Pick the largest single incoming leg as "the" receipt for this tx.
      if (amt > chosenAmount) {
        chosenAmount = amt;
        chosenMint = t.mint;
        chosenFrom = t.fromUserAccount ?? null;
      }
    } else if (t.fromUserAccount === walletAddress) {
      outboundTokens = true;
    }
  }

  // Step 3: outbound tokens means this was a swap-like, not a free receipt.
  if (outboundTokens) return NOT_A_RECEIPT;
  if (!chosenMint) return NOT_A_RECEIPT;

  return {
    isReceipt: true,
    tokenMint: chosenMint,
    tokenAmount: chosenAmount,
    fromAddress: chosenFrom,
  };
}

const NOT_A_RECEIPT: TokenReceipt = {
  isReceipt: false,
  tokenMint: null,
  tokenAmount: 0,
  fromAddress: null,
};

// ---------------------------------------------------------------------------
// Dust / irrelevant-tx filter
// ---------------------------------------------------------------------------

/**
 * True if this transaction should be skipped before any further processing.
 * Caller decides whether to also skip caching it.
 */
export function isDustOrIrrelevant(tx: HeliusEnhancedTx, walletAddress: string): boolean {
  if (tx.transactionError) return true; // failed tx
  if (tx.type === 'COMPRESSED_NFT_MINT') return true; // NFT spam

  // Address-poisoning dust: SYSTEM_PROGRAM transfer with no SPL token activity
  // and a tiny inbound SOL amount (under 0.001 SOL, typical attacker pattern).
  if (tx.type === 'TRANSFER' && tx.source === 'SYSTEM_PROGRAM') {
    const hasTokens = (tx.tokenTransfers ?? []).length > 0;
    if (!hasTokens) {
      const inboundLamports = (tx.nativeTransfers ?? [])
        .filter((n) => n.toUserAccount === walletAddress)
        .reduce((sum, n) => sum + Number(n.amount ?? 0), 0);
      const inboundSol = inboundLamports / LAMPORTS_PER_SOL;
      if (inboundSol < 0.001) return true;
    }
  }

  return false;
}
