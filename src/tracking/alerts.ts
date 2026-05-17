/**
 * Alert dispatcher — the heart of Phase C.
 *
 * For each NormalizedSwap from the webhook parser:
 *   1. Dedup by signature (alerts.signature has UNIQUE constraint).
 *   2. Honor global /pause and per-wallet pause (active = 0).
 *   3. Pull token metadata (60s cache).
 *   4. For SELLs: compute realized PnL on this token from prior alert rows.
 *   5. Compute USD value of the swap leg via the current SOL price.
 *   6. Format the alert text + attach inline keyboard.
 *   7. Broadcast to all authorized chats.
 *   8. Append to Google Sheets.
 *   9. INSERT the alert row (including sheets_row for later note edits).
 *
 * Per-wallet PnL on sells:
 *   We only have what we've seen since the wallet started being tracked
 *   (the `alerts` table). Wallets that bought a token BEFORE being added
 *   won't have a computable PnL for the first sells — we just omit the
 *   PnL block.
 */

import { logger } from '../utils/logger';
import { getDb, getState } from '../db';
import { getBot } from '../telegram/bot';
import { formatAlert } from '../telegram/formatters';
import { alertKeyboard } from '../telegram/keyboards';
import { getTokenInfo } from '../metadata/token';
import { getSolUsdAt } from '../metadata/price';
import { parseHeliusBatch, type NormalizedSwap } from '../webhook/parser';
import type { HeliusEnhancedTx } from '../utils/helius';
import { getWallet, getActiveAddresses, getWalletMap } from './wallets';
import { appendAlertRow } from '../journal/sheets';
import type { AppConfig } from '../config';

let _config: AppConfig | null = null;
/** Cache of authorized chat IDs — populated by initAlerts. */
let _authorizedChatIds: number[] = [];

export function initAlerts(config: AppConfig): void {
  _config = config;
  _authorizedChatIds = config.telegram.authorizedChatIds.slice();
}

/**
 * Entry point called by the Express webhook receiver.
 * Returns the number of alerts actually dispatched (after dedup + filters).
 */
export async function dispatchAlerts(payload: HeliusEnhancedTx[]): Promise<number> {
  if (!_config) throw new Error('initAlerts(config) must be called before dispatchAlerts');

  // Snapshot the tracked wallet set (fresh each call — cheap SQLite hit).
  const trackedSet = new Set(getActiveAddresses());
  // Include paused wallets in the set so they still get parsed (so we can
  // log "muted" decisions) — actually, simpler: only parse active wallets.
  // Paused wallets are still in the Helius subscription but we just drop.
  for (const addr of getAllPausedAddresses()) trackedSet.add(addr);

  const swaps = parseHeliusBatch(payload, trackedSet);
  if (swaps.length === 0) return 0;

  const walletMap = getWalletMap();
  const globalPaused = getState('alerts_paused') === '1';

  let dispatched = 0;
  for (const s of swaps) {
    try {
      const fired = await dispatchOne(s, walletMap, globalPaused);
      if (fired) dispatched += 1;
    } catch (err) {
      logger.error('alert dispatch failed', {
        signature: s.signature,
        wallet: s.walletAddress,
        error: (err as Error).message,
      });
    }
  }
  return dispatched;
}

async function dispatchOne(
  swap: NormalizedSwap,
  walletMap: Map<string, ReturnType<typeof getWallet>>,
  globalPaused: boolean
): Promise<boolean> {
  const wallet = walletMap.get(swap.walletAddress);
  if (!wallet) {
    logger.debug('alert: wallet no longer tracked', { wallet: swap.walletAddress });
    return false;
  }

  // Dedup: signature is UNIQUE in alerts.
  if (isAlreadyAlerted(swap.signature)) {
    logger.debug('alert: duplicate signature, skipping', { signature: swap.signature });
    return false;
  }

  // Honor pause flags.
  if (globalPaused) {
    logger.debug('alert: globally paused, suppressing', { signature: swap.signature });
    // Still record so /recent reflects activity? Spec says /pause silences alerts.
    // We log but don't insert — keeps /recent showing only what was sent.
    return false;
  }
  if (wallet.active !== 1) {
    logger.debug('alert: wallet paused, suppressing', { wallet: wallet.address });
    return false;
  }

  // Metadata + current SOL price for USD conversion.
  const [tokenInfo, solPriceNow] = await Promise.all([
    safeMetadata(swap.tokenMint),
    safeSolPrice(),
  ]);

  const usdValue = solPriceNow !== null ? swap.solAmount * solPriceNow : null;

  // SELL: try to compute realized PnL from prior alerts.
  let realizedPnl: { pnlUsd: number; pnlPct: number; holdSeconds: number } | undefined;
  if (swap.action === 'SELL') {
    const pnl = await computeSellPnl(swap, solPriceNow);
    if (pnl) realizedPnl = pnl;
  }

  // Build message + keyboard.
  const text = formatAlert({
    action: swap.action,
    walletNickname: wallet.nickname,
    walletAddress: wallet.address,
    tokenName: tokenInfo.name,
    tokenSymbol: tokenInfo.symbol,
    tokenAddress: swap.tokenMint,
    solAmount: swap.solAmount,
    usdValue,
    tokenPrice: tokenInfo.priceUsd,
    marketCap: tokenInfo.marketCapUsd,
    liquidity: tokenInfo.liquidityUsd,
    blockTime: swap.blockTime,
    realizedPnl,
  });
  const keyboard = alertKeyboard({
    walletAddress: wallet.address,
    tokenAddress: swap.tokenMint,
    signature: swap.signature,
  });

  // Broadcast.
  await broadcastAlert(text, keyboard);

  // Google Sheets (best-effort — failure here shouldn't block alert).
  let sheetsRow: number | null = null;
  try {
    sheetsRow = await appendAlertRow({
      timestampIso: new Date().toISOString(),
      walletAddress: wallet.address,
      walletNickname: wallet.nickname,
      action: swap.action,
      tokenName: tokenInfo.name,
      tokenSymbol: tokenInfo.symbol,
      tokenAddress: swap.tokenMint,
      walletSolAmount: swap.solAmount,
      walletUsdValue: usdValue,
      tokenPrice: tokenInfo.priceUsd,
      marketCap: tokenInfo.marketCapUsd,
      liquidity: tokenInfo.liquidityUsd,
      walletRealizedPnlUsd: realizedPnl?.pnlUsd ?? null,
      walletHoldTime: realizedPnl ? formatHold(realizedPnl.holdSeconds) : null,
      signature: swap.signature,
      dexscreenerLink: `https://dexscreener.com/solana/${swap.tokenMint}`,
      rugcheckLink: `https://rugcheck.xyz/tokens/${swap.tokenMint}`,
      gmgnLink: `https://gmgn.ai/sol/address/${wallet.address}`,
    });
  } catch (err) {
    logger.warn('Sheets append failed; alert still sent', {
      signature: swap.signature,
      error: (err as Error).message,
    });
  }

  // Persist (after broadcast so the dedup record always reflects a sent alert).
  insertAlert(swap, tokenInfo.symbol, usdValue, sheetsRow);

  logger.info('alert dispatched', {
    wallet: wallet.nickname,
    action: swap.action,
    token: tokenInfo.symbol ?? swap.tokenMint.slice(0, 8),
    sol: swap.solAmount.toFixed(4),
    usd: usdValue?.toFixed(2),
    sheetsRow,
  });
  return true;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isAlreadyAlerted(signature: string): boolean {
  const row = getDb()
    .prepare<[string], { id: number }>(`SELECT id FROM alerts WHERE signature = ?`)
    .get(signature);
  return !!row;
}

function insertAlert(
  swap: NormalizedSwap,
  symbol: string | null,
  usdValue: number | null,
  sheetsRow: number | null
): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO alerts
          (signature, wallet_address, action, token_address, token_symbol,
           sol_amount, usd_value, fired_at, sheets_logged, sheets_row, token_amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        swap.signature,
        swap.walletAddress,
        swap.action,
        swap.tokenMint,
        symbol,
        swap.solAmount,
        usdValue,
        Date.now(),
        sheetsRow !== null ? 1 : 0,
        sheetsRow,
        swap.tokenAmount
      );
  } catch (err) {
    // UNIQUE constraint -> a competing webhook redelivery beat us. Fine.
    logger.debug('alerts insert race or duplicate', {
      signature: swap.signature,
      error: (err as Error).message,
    });
  }
}

async function safeMetadata(mint: string) {
  try {
    return await getTokenInfo(mint);
  } catch (err) {
    logger.warn('token metadata lookup failed; using placeholders', {
      mint,
      error: (err as Error).message,
    });
    return {
      mint,
      name: null,
      symbol: null,
      priceUsd: null,
      marketCapUsd: null,
      liquidityUsd: null,
      source: 'unknown' as const,
    };
  }
}

async function safeSolPrice(): Promise<number | null> {
  try {
    return await getSolUsdAt(Math.floor(Date.now() / 1000));
  } catch {
    return null;
  }
}

interface PriorRow {
  action: 'BUY' | 'SELL';
  sol_amount: number | null;
  token_amount: number | null;
  fired_at: number;
}

/**
 * Average-cost PnL for the wallet's prior position in this token.
 *
 * Returns null when there are no prior BUY alerts (e.g. the wallet bought
 * before we started tracking it).
 */
async function computeSellPnl(
  swap: NormalizedSwap,
  solPriceNow: number | null
): Promise<{ pnlUsd: number; pnlPct: number; holdSeconds: number } | null> {
  const rows = getDb()
    .prepare<[string, string], PriorRow>(
      `SELECT action, sol_amount, token_amount, fired_at
       FROM alerts
       WHERE wallet_address = ? AND token_address = ?
       ORDER BY fired_at ASC`
    )
    .all(swap.walletAddress, swap.tokenMint);

  let boughtSol = 0;
  let boughtTokens = 0;
  let soldTokens = 0;
  let firstBuyAt: number | null = null;
  for (const r of rows) {
    if (!Number.isFinite(r.sol_amount) || !Number.isFinite(r.token_amount)) continue;
    if (r.action === 'BUY') {
      boughtSol += r.sol_amount ?? 0;
      boughtTokens += r.token_amount ?? 0;
      if (firstBuyAt === null) firstBuyAt = r.fired_at;
    } else {
      soldTokens += r.token_amount ?? 0;
    }
  }

  if (boughtTokens <= 0 || firstBuyAt === null || solPriceNow === null) return null;

  const avgCostSolPerToken = boughtSol / boughtTokens;
  const proratedCostSol = swap.tokenAmount * avgCostSolPerToken;
  const realizedSol = swap.solAmount - proratedCostSol;
  const pnlUsd = realizedSol * solPriceNow;
  const pnlPct = proratedCostSol > 0 ? (realizedSol / proratedCostSol) * 100 : 0;
  const holdSeconds = Math.max(0, swap.blockTime - Math.floor(firstBuyAt / 1000));

  return { pnlUsd, pnlPct, holdSeconds };
}

function formatHold(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function getAllPausedAddresses(): string[] {
  return getDb()
    .prepare<[], { address: string }>(
      `SELECT address FROM tracked_wallets WHERE active = 0`
    )
    .all()
    .map((r) => r.address);
}

async function broadcastAlert(
  text: string,
  keyboard: ReturnType<typeof alertKeyboard>
): Promise<void> {
  const bot = getBot();
  for (const chatId of _authorizedChatIds) {
    try {
      await bot.sendMessage(chatId, text, { reply_markup: keyboard });
    } catch (err) {
      logger.warn('alert delivery failed for chat', {
        chatId,
        error: (err as Error).message,
      });
    }
  }
}

/**
 * Public helper used by /recent — looks up the last N alerts plus their
 * wallet nicknames so the formatter can render them.
 */
export function getRecentAlerts(limit: number): Array<{
  id: number;
  signature: string;
  wallet_address: string;
  action: 'BUY' | 'SELL';
  token_address: string;
  token_symbol: string | null;
  sol_amount: number | null;
  usd_value: number | null;
  fired_at: number;
}> {
  return getDb()
    .prepare<[number], {
      id: number;
      signature: string;
      wallet_address: string;
      action: 'BUY' | 'SELL';
      token_address: string;
      token_symbol: string | null;
      sol_amount: number | null;
      usd_value: number | null;
      fired_at: number;
    }>(
      `SELECT id, signature, wallet_address, action, token_address,
              token_symbol, sol_amount, usd_value, fired_at
       FROM alerts ORDER BY fired_at DESC LIMIT ?`
    )
    .all(Math.max(1, Math.min(50, limit)));
}

/** Look up an alert row by signature (for "Add note" callback). */
export function getAlertBySignature(signature: string): {
  id: number;
  wallet_address: string;
  sheets_row: number | null;
} | null {
  return (
    getDb()
      .prepare<[string], { id: number; wallet_address: string; sheets_row: number | null }>(
        `SELECT id, wallet_address, sheets_row FROM alerts WHERE signature = ?`
      )
      .get(signature) ?? null
  );
}
