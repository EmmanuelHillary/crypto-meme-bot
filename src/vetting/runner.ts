/**
 * Vetting orchestrator.
 *
 * runForWallet(): full pipeline for one address.
 *   1. Validate address
 *   2. Fetch enhanced transaction history (cached)
 *   3. Classify swaps + compute activity metrics
 *   4. Compute PnL
 *   5. Trace funding source
 *   6. Detect sniper buys
 *   7. Build report
 *   8. Persist row in vetting_results
 *
 * runForBatch(): iterates over addresses with progress callbacks.
 *   Per-wallet errors are caught so one bad apple doesn't kill the batch.
 */

import { assertValidAddress } from '../utils/solana';
import { logger } from '../utils/logger';
import { getDb } from '../db';
import type { AppConfig } from '../config';
import { fetchWalletTransactions } from './fetcher';
import { classifySwaps, computeActivity } from './activity';
import { computePnl } from './pnl';
import { traceFunding } from './funding';
import { detectSniperBuys } from './sniper';
import { buildReport, type VettingReport } from './report';

export interface RunOptions {
  config: AppConfig;
  forceRefresh?: boolean;
  onProgress?: (info: ProgressInfo) => void;
}

export interface ProgressInfo {
  step: 'fetch' | 'classify' | 'pnl' | 'funding' | 'sniper' | 'report' | 'persist' | 'done';
  detail?: string;
  fetched?: number;
}

export async function runForWallet(
  walletAddress: string,
  opts: RunOptions
): Promise<VettingReport> {
  assertValidAddress(walletAddress, 'wallet address');
  const cfg = opts.config.vetting;
  const tag = walletAddress.slice(0, 8);

  logger.info('vetting started', { wallet: walletAddress, forceRefresh: !!opts.forceRefresh });

  opts.onProgress?.({ step: 'fetch' });
  const fetch = await fetchWalletTransactions(walletAddress, {
    lookbackDays: cfg.lookbackDays,
    forceRefresh: opts.forceRefresh,
    onProgress: (p) => opts.onProgress?.({ step: 'fetch', fetched: p.fetched }),
  });

  opts.onProgress?.({ step: 'classify' });
  const { swaps, cashMovements } = classifySwaps(fetch.transactions, walletAddress);
  const activity = computeActivity(swaps);
  logger.debug('classified swaps', {
    wallet: tag,
    tradingSwaps: swaps.length,
    cashMovements: cashMovements.length,
  });

  opts.onProgress?.({ step: 'pnl' });
  const pnl = await computePnl(swaps);

  opts.onProgress?.({ step: 'funding' });
  const funding = await traceFunding(walletAddress, {
    maxHops: cfg.fundingTrace.maxHops,
    cexList: opts.config.cexAddresses,
    treatAsInformational: cfg.fundingTrace.treatAsInformational,
  });

  opts.onProgress?.({ step: 'sniper' });
  const sniper = await detectSniperBuys(swaps, {
    slotToleranceForLaunchBuy: cfg.sniperDetection.slotToleranceForLaunchBuy,
  });

  opts.onProgress?.({ step: 'report' });
  const report = await buildReport({
    walletAddress,
    config: cfg,
    activity,
    pnl,
    funding,
    sniper,
    swaps,
    cashMovements,
  });

  opts.onProgress?.({ step: 'persist' });
  persistResult(report);

  opts.onProgress?.({ step: 'done' });
  logger.info('vetting complete', {
    wallet: tag,
    verdict: report.verdict,
    criteria: `${report.criteriaMet}/${report.criteriaTotal}`,
  });
  return report;
}

export interface BatchProgress {
  current: number;
  total: number;
  walletAddress: string;
  result?: VettingReport;
  error?: string;
}

export async function runForBatch(
  walletAddresses: string[],
  opts: RunOptions & { onWallet?: (p: BatchProgress) => void }
): Promise<{ reports: VettingReport[]; failures: Array<{ wallet: string; error: string }> }> {
  const reports: VettingReport[] = [];
  const failures: Array<{ wallet: string; error: string }> = [];
  let i = 0;
  for (const w of walletAddresses) {
    i += 1;
    try {
      const r = await runForWallet(w, opts);
      reports.push(r);
      opts.onWallet?.({ current: i, total: walletAddresses.length, walletAddress: w, result: r });
    } catch (err) {
      const msg = (err as Error).message;
      failures.push({ wallet: w, error: msg });
      logger.warn('batch vetting: wallet failed', { wallet: w, error: msg });
      opts.onWallet?.({ current: i, total: walletAddresses.length, walletAddress: w, error: msg });
    }
  }
  return { reports, failures };
}

function persistResult(report: VettingReport): void {
  getDb()
    .prepare(
      `INSERT INTO vetting_results
         (wallet_address, run_at, verdict, criteria_met, criteria_total,
          realized_pnl_usd, win_rate, total_trades, unique_tokens,
          avg_hold_minutes, funding_source, sniper_buy_pct, raw_report_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      report.walletAddress,
      report.runAt,
      report.verdict,
      report.criteriaMet,
      report.criteriaTotal,
      report.realizedPnlUsd,
      report.winRate,
      report.totalTrades,
      report.uniqueTokens,
      report.avgHoldMinutes,
      report.fundingSource,
      report.sniperBuyPct,
      JSON.stringify({
        perToken: report.perToken,
        biggestWin: report.biggestWin,
        biggestLoss: report.biggestLoss,
        notes: report.notes,
        pricingGaps: report.pricingGaps,
        plain: report.plain,
      })
    );
}

// ---------------------------------------------------------------------------
// History query (used by /vethistory and /export)
// ---------------------------------------------------------------------------

export interface VettingHistoryRow {
  id: number;
  wallet_address: string;
  run_at: number;
  verdict: 'PASS' | 'FAIL';
  criteria_met: number;
  criteria_total: number;
  realized_pnl_usd: number | null;
  win_rate: number | null;
  total_trades: number | null;
  unique_tokens: number | null;
  avg_hold_minutes: number | null;
  funding_source: string | null;
  sniper_buy_pct: number | null;
  raw_report_json: string | null;
}

export function getVettingHistory(walletAddress: string, limit = 5): VettingHistoryRow[] {
  return getDb()
    .prepare<[string, number], VettingHistoryRow>(
      `SELECT * FROM vetting_results WHERE wallet_address = ? ORDER BY run_at DESC LIMIT ?`
    )
    .all(walletAddress, limit);
}

export function getMostRecentVetting(walletAddress: string): VettingHistoryRow | null {
  const rows = getVettingHistory(walletAddress, 1);
  return rows[0] ?? null;
}

export function getAllVettingsSince(unixMs: number): VettingHistoryRow[] {
  return getDb()
    .prepare<[number], VettingHistoryRow>(
      `SELECT * FROM vetting_results WHERE run_at >= ? ORDER BY run_at DESC`
    )
    .all(unixMs);
}
