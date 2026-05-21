/**
 * Alert dispatcher (Phase C base + Phase D KOL routing).
 *
 * Routing matrix:
 *
 *   wallet.category = 'trader'
 *     BUY  swap     → alert (existing Phase C flow)
 *     SELL swap     → alert + sheets row + realized-PnL line
 *     receipt       → ignore (KOLs only)
 *
 *   wallet.category = 'kol'
 *     BUY  swap     → SUPPRESS (KOL buys are own positions, not allocation supply)
 *     SELL swap     → alert; if token is in watched_tokens, additionally fire
 *                     a KOL exit alert
 *     receipt       → record in token_allocations; run coordination check;
 *                     optionally fire a single-receipt info alert; if token
 *                     is watched, fire escalation
 *
 * All dispatches honour:
 *   - global pause toggle (`alerts_paused` in bot_state)
 *   - per-wallet active flag (active=0 suppresses alerts but keeps the
 *     wallet on the Helius subscription)
 *   - signature-level dedup against the `alerts` table for swaps and against
 *     (wallet, signature) in `token_allocations` for receipts
 *
 * Every webhook also bumps `tracked_wallets.last_active_at` so the KOL
 * freshness filter works.
 */

import { logger } from '../utils/logger';
import { getDb, getState, type TrackedWalletRow } from '../db';
import { getBot } from '../telegram/bot';
import {
  formatAlert,
  formatReceiptAlert,
  formatCoordinationAlert,
  formatKolExitAlert,
  formatEscalationAlert,
} from '../telegram/formatters';
import { alertKeyboard, coordinationKeyboard } from '../telegram/keyboards';
import { getTokenInfo } from '../metadata/token';
import { getSolUsdAt } from '../metadata/price';
import {
  parseHeliusBatch,
  type NormalizedSwap,
  type NormalizedReceipt,
} from '../webhook/parser';
import type { HeliusEnhancedTx } from '../utils/helius';
import {
  getActiveAddresses,
  getWalletMap,
  bumpLastActive,
} from './wallets';
import { appendAlertRow, appendCoordinationRow } from '../journal/sheets';
import type { AppConfig } from '../config';
import { recordReceipt, checkCoordination, type CoordinationSignal } from '../coordination/detector';
import {
  isTokenWatched,
  noteEscalation,
} from '../coordination/watcher';

let _config: AppConfig | null = null;
let _authorizedChatIds: number[] = [];
let _ignoredMints: Set<string> = new Set();

export function initAlerts(config: AppConfig): void {
  _config = config;
  _authorizedChatIds = config.telegram.authorizedChatIds.slice();
  _ignoredMints = new Set(config.ignoredTokens.map((t) => t.mint));
}

/** Entry point used by the Express webhook receiver. */
export async function dispatchAlerts(payload: HeliusEnhancedTx[]): Promise<number> {
  if (!_config) throw new Error('initAlerts(config) must be called before dispatchAlerts');

  // Snapshot the tracked wallet set (active + paused — paused wallets stay
  // subscribed so we can re-enable instantly).
  const allAddresses = new Set<string>(getActiveAddresses());
  for (const addr of getAllPausedAddresses()) allAddresses.add(addr);

  const { swaps, receipts } = parseHeliusBatch(payload, allAddresses, _ignoredMints);
  if (swaps.length === 0 && receipts.length === 0) return 0;

  const walletMap = getWalletMap();
  const globalPaused = getState('alerts_paused') === '1';

  // Bump last_active_at for every wallet we observed this batch.
  const touched = new Set<string>();
  for (const s of swaps) touched.add(s.walletAddress);
  for (const r of receipts) touched.add(r.walletAddress);
  if (touched.size > 0) bumpLastActive(touched, Date.now());

  let dispatched = 0;
  for (const swap of swaps) {
    try {
      const w = walletMap.get(swap.walletAddress);
      if (!w) continue;
      const fired = await dispatchSwap(swap, w, globalPaused);
      if (fired) dispatched += 1;
    } catch (err) {
      logger.error('swap dispatch failed', {
        signature: swap.signature,
        error: (err as Error).message,
      });
    }
  }
  for (const receipt of receipts) {
    try {
      const w = walletMap.get(receipt.walletAddress);
      if (!w) continue;
      const fired = await dispatchReceipt(receipt, w, globalPaused);
      if (fired) dispatched += 1;
    } catch (err) {
      logger.error('receipt dispatch failed', {
        signature: receipt.signature,
        error: (err as Error).message,
      });
    }
  }
  return dispatched;
}

// ---------------------------------------------------------------------------
// Swap path (trader BUY/SELL + KOL SELL)
// ---------------------------------------------------------------------------

async function dispatchSwap(
  swap: NormalizedSwap,
  wallet: TrackedWalletRow,
  globalPaused: boolean
): Promise<boolean> {
  // Phase D rule: KOL buys aren't real positions.
  if (wallet.category === 'kol' && swap.action === 'BUY') {
    logger.debug('alert: suppressed KOL buy', {
      wallet: wallet.address,
      signature: swap.signature,
    });
    return false;
  }

  if (isAlreadyAlerted(swap.signature)) return false;
  if (globalPaused) return false;
  if (wallet.active !== 1) return false;

  const [tokenInfo, solPriceNow] = await Promise.all([
    safeMetadata(swap.tokenMint),
    safeSolPrice(),
  ]);
  const usdValue = solPriceNow !== null ? swap.solAmount * solPriceNow : null;

  let realizedPnl: { pnlUsd: number; pnlPct: number; holdSeconds: number } | undefined;
  if (swap.action === 'SELL') {
    const pnl = await computeSellPnl(swap, solPriceNow);
    if (pnl) realizedPnl = pnl;
  }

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
  await broadcast(text, keyboard);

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
    logger.warn('Sheets append failed', { error: (err as Error).message });
  }

  insertAlert(swap, tokenInfo.symbol, usdValue, sheetsRow);

  // Phase D: KOL exit on a watched token → fire a second, distinct alert.
  if (
    wallet.category === 'kol' &&
    swap.action === 'SELL' &&
    isTokenWatched(swap.tokenMint)
  ) {
    const exitText = formatKolExitAlert({
      walletNickname: wallet.nickname,
      walletAddress: wallet.address,
      tokenSymbol: tokenInfo.symbol,
      tokenAddress: swap.tokenMint,
      solAmount: swap.solAmount,
      usdValue,
      blockTime: swap.blockTime,
    });
    await broadcast(exitText);
    logger.info('KOL exit alert fired', {
      wallet: wallet.nickname,
      token: tokenInfo.symbol ?? swap.tokenMint.slice(0, 8),
    });
  }

  logger.info('alert dispatched', {
    wallet: wallet.nickname,
    category: wallet.category,
    action: swap.action,
    token: tokenInfo.symbol ?? swap.tokenMint.slice(0, 8),
  });
  return true;
}

// ---------------------------------------------------------------------------
// Receipt path (KOL only)
// ---------------------------------------------------------------------------

async function dispatchReceipt(
  receipt: NormalizedReceipt,
  wallet: TrackedWalletRow,
  globalPaused: boolean
): Promise<boolean> {
  if (wallet.category !== 'kol') return false;
  if (wallet.active !== 1) return false;

  const meta = await safeMetadata(receipt.tokenMint);
  const isNew = recordReceipt({
    receipt,
    tokenSymbol: meta.symbol,
    tokenName: meta.name,
  });
  if (!isNew) return false; // already recorded — webhook redelivery

  // Optional small-receipt filter: skip when token has known MC and the
  // received amount is worth < minReceiptUsdValue (mostly catches dust).
  const cfg = _config!.coordination;
  if (cfg.ignoreSmallReceipts && meta.priceUsd && meta.priceUsd > 0) {
    const usd = receipt.tokenAmount * meta.priceUsd;
    if (usd < cfg.minReceiptUsdValue) {
      logger.debug('receipt: under minReceiptUsdValue, suppressing alert', {
        signature: receipt.signature,
        usd,
      });
      // Still let the coordination detector see it (it's recorded in DB).
      return await runCoordinationCheck(receipt, meta.symbol);
    }
  }

  if (!globalPaused) {
    const text = formatReceiptAlert({
      walletNickname: wallet.nickname,
      walletAddress: wallet.address,
      tokenName: meta.name,
      tokenSymbol: meta.symbol,
      tokenAddress: receipt.tokenMint,
      amount: receipt.tokenAmount,
      fromAddress: receipt.fromAddress,
      blockTime: receipt.blockTime,
    });
    const keyboard = alertKeyboard({
      walletAddress: wallet.address,
      tokenAddress: receipt.tokenMint,
      signature: receipt.signature,
    });
    await broadcast(text, keyboard);
  }

  // Escalation on watched tokens — surface that the coordination is growing.
  if (isTokenWatched(receipt.tokenMint)) {
    const { totalCount, spanSeconds, newCount } = noteEscalation(
      receipt.tokenMint,
      receipt.blockTime * 1000
    );
    if (totalCount > 0) {
      await broadcast(
        formatEscalationAlert({
          tokenSymbol: meta.symbol,
          tokenAddress: receipt.tokenMint,
          newCount,
          totalCount,
          spanSeconds,
        })
      );
    }
  }

  return await runCoordinationCheck(receipt, meta.symbol);
}

async function runCoordinationCheck(
  receipt: NormalizedReceipt,
  tokenSymbol: string | null
): Promise<boolean> {
  const sig = checkCoordination({
    tokenAddress: receipt.tokenMint,
    config: _config!.coordination,
  });
  if (!sig) return true; // receipt was recorded but no coord alert yet
  await dispatchCoordinationAlert(sig);
  return true;
}

// ---------------------------------------------------------------------------
// Coordination alert dispatch
// ---------------------------------------------------------------------------

export async function dispatchCoordinationAlert(sig: CoordinationSignal): Promise<void> {
  const meta = await safeMetadata(sig.tokenAddress);
  const walletMap = getWalletMap();

  const walletLines = sig.walletAddresses.map((addr) => {
    const w = walletMap.get(addr);
    if (!w) return shortAddrPlain(addr);
    const tw = parseTwitter(w.notes);
    return `${tw ? `${tw} ` : ''}(${w.nickname})`;
  });

  const text = formatCoordinationAlert({
    tokenSymbol: meta.symbol,
    tokenName: meta.name,
    tokenAddress: sig.tokenAddress,
    marketCapUsd: meta.marketCapUsd,
    liquidityUsd: meta.liquidityUsd,
    tokenAgeSeconds: null,
    walletCount: sig.walletCount,
    walletLines,
    firstReceiptAt: sig.firstReceiptAt,
    lastReceiptAt: sig.lastReceiptAt,
    displayTimezone: _config!.runtime.displayTimezone,
  });
  const keyboard = coordinationKeyboard({
    tokenAddress: sig.tokenAddress,
    alertId: sig.alertId,
  });
  await broadcast(text, keyboard);

  // Sheets row for the Coordination tab.
  try {
    const row = await appendCoordinationRow({
      timestampIso: new Date().toISOString(),
      tokenSymbol: meta.symbol,
      tokenName: meta.name,
      tokenAddress: sig.tokenAddress,
      marketCapUsd: meta.marketCapUsd,
      liquidityUsd: meta.liquidityUsd,
      walletCount: sig.walletCount,
      wallets: walletLines.join(' | '),
      windowStartIso: new Date(sig.firstReceiptAt).toISOString(),
      windowEndIso: new Date(sig.lastReceiptAt).toISOString(),
      dexscreenerLink: `https://dexscreener.com/solana/${sig.tokenAddress}`,
      rugcheckLink: `https://rugcheck.xyz/tokens/${sig.tokenAddress}`,
      bubblemapsLink: `https://app.bubblemaps.io/sol/token/${sig.tokenAddress}`,
    });
    if (row !== null) {
      getDb()
        .prepare(`UPDATE coordination_alerts SET sheets_logged = 1, sheets_row = ? WHERE id = ?`)
        .run(row, sig.alertId);
    }
  } catch (err) {
    logger.warn('Coordination Sheets append failed', { error: (err as Error).message });
  }

  logger.info('coordination alert dispatched', {
    token: meta.symbol ?? sig.tokenAddress.slice(0, 8),
    wallets: sig.walletCount,
  });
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
    logger.warn('metadata lookup failed; placeholders', {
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
  try { return await getSolUsdAt(Math.floor(Date.now() / 1000)); } catch { return null; }
}

interface PriorRow {
  action: 'BUY' | 'SELL';
  sol_amount: number | null;
  token_amount: number | null;
  fired_at: number;
}

async function computeSellPnl(
  swap: NormalizedSwap,
  solPriceNow: number | null
): Promise<{ pnlUsd: number; pnlPct: number; holdSeconds: number } | null> {
  const rows = getDb()
    .prepare<[string, string], PriorRow>(
      `SELECT action, sol_amount, token_amount, fired_at
       FROM alerts WHERE wallet_address = ? AND token_address = ?
       ORDER BY fired_at ASC`
    )
    .all(swap.walletAddress, swap.tokenMint);

  let boughtSol = 0;
  let boughtTokens = 0;
  let firstBuyAt: number | null = null;
  for (const r of rows) {
    if (!Number.isFinite(r.sol_amount) || !Number.isFinite(r.token_amount)) continue;
    if (r.action === 'BUY') {
      boughtSol += r.sol_amount ?? 0;
      boughtTokens += r.token_amount ?? 0;
      if (firstBuyAt === null) firstBuyAt = r.fired_at;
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
    .prepare<[], { address: string }>(`SELECT address FROM tracked_wallets WHERE active = 0`)
    .all()
    .map((r) => r.address);
}

async function broadcast(text: string, keyboard?: ReturnType<typeof alertKeyboard>): Promise<void> {
  const bot = getBot();
  for (const chatId of _authorizedChatIds) {
    try {
      await bot.sendMessage(chatId, text, keyboard ? { reply_markup: keyboard } : {});
    } catch (err) {
      logger.warn('alert delivery failed for chat', {
        chatId,
        error: (err as Error).message,
      });
    }
  }
}

function parseTwitter(notes: string | null): string | null {
  if (!notes) return null;
  const m = /twitter:(@?\S+)/i.exec(notes);
  return m ? (m[1].startsWith('@') ? m[1] : `@${m[1]}`) : null;
}

function shortAddrPlain(s: string): string {
  return s.length > 10 ? `${s.slice(0, 4)}...${s.slice(-4)}` : s;
}

// ---------------------------------------------------------------------------
// Lookups used by Telegram /recent and the note-callback handler
// ---------------------------------------------------------------------------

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
