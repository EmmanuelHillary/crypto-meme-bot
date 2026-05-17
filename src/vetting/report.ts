/**
 * Vetting report builder.
 *
 * Takes raw metrics from the upstream calculators, applies the configured
 * thresholds, counts criteria met, and renders the exact formatted text
 * block from the spec.
 *
 * Outputs:
 *   - structured `VettingReport` object (for DB persistence + JSON export)
 *   - `text` rendered for Telegram (already wrapped in triple-backticks)
 *
 * Criterion catalogue (7 by default):
 *   1. Realized PnL  >= minRealizedPnlUsd
 *   2. Win rate      >= minWinRate
 *   3. Trades        between min/maxTradesPerMonth (scaled by lookbackDays)
 *   4. Unique tokens >= minUniqueTokens
 *   5. Avg hold      >= minAverageHoldTimeMinutes
 *   6. Funding       traced (or pass-by-default if treatAsInformational)
 *   7. Sniper        sniper_buy_pct <= warnIfSniperBuyPctAbove (warning only)
 *
 * "N/A" criteria don't count toward `criteriaMet` or `criteriaTotal`.
 */

import type { VettingConfig } from '../config';
import type { ActivityMetrics, Swap } from './activity';
import type { PnlResult, TokenPnl } from './pnl';
import type { FundingResult } from './funding';
import type { SniperResult } from './sniper';
import { getTokenInfo } from '../metadata/token';
import { shortAddress } from '../utils/solana';

// Re-export Swap so callers (CLI) can type cashMovements without importing activity.ts.
export type { Swap };

type CriterionStatus = 'pass' | 'fail' | 'warn' | 'na';

export interface CriterionLine {
  key: string;
  status: CriterionStatus;
  label: string;
  value: string;
  target: string;
}

export interface VettingReport {
  walletAddress: string;
  runAt: number; // ms
  lookbackDays: number;
  verdict: 'PASS' | 'FAIL';
  criteriaMet: number;
  criteriaTotal: number;

  // Headline metrics (also persisted to vetting_results)
  realizedPnlUsd: number | null;
  winRate: number | null;
  totalTrades: number;
  uniqueTokens: number;
  avgHoldMinutes: number | null;
  fundingSource: string;
  sniperBuyPct: number | null;

  // For export / JSON appendix
  perToken: TokenPnl[];
  biggestWin: { mint: string; symbol: string | null; pnlUsd: number } | null;
  biggestLoss: { mint: string; symbol: string | null; pnlUsd: number } | null;
  pricingGaps: number;
  notes: string[];
  /** SOL ↔ stablecoin / liquid-stake movements excluded from PnL. */
  cashMovements?: Swap[];

  /** Pre-rendered Telegram text (already inside ``` block). */
  text: string;
  /** Same text without the triple-backticks (for .txt export). */
  plain: string;
}

export async function buildReport(args: {
  walletAddress: string;
  config: VettingConfig;
  activity: ActivityMetrics;
  pnl: PnlResult;
  funding: FundingResult;
  sniper: SniperResult;
  swaps: Swap[];
  cashMovements?: Swap[];
}): Promise<VettingReport> {
  const { walletAddress, config, activity, pnl, funding, sniper, cashMovements } = args;
  const lookbackDays = config.lookbackDays;
  const monthlyScale = lookbackDays / 30;
  const minTrades = Math.max(1, Math.round(config.thresholds.minTradesPerMonth * monthlyScale));
  const maxTrades = Math.max(minTrades, Math.round(config.thresholds.maxTradesPerMonth * monthlyScale));

  // Resolve symbols for biggest win / loss + pricing-gap notes.
  const biggestWin = pnl.biggestWin
    ? {
        mint: pnl.biggestWin.mint,
        symbol: (await safeSymbol(pnl.biggestWin.mint)),
        pnlUsd: pnl.biggestWin.pnlUsd,
      }
    : null;
  const biggestLoss = pnl.biggestLoss
    ? {
        mint: pnl.biggestLoss.mint,
        symbol: (await safeSymbol(pnl.biggestLoss.mint)),
        pnlUsd: pnl.biggestLoss.pnlUsd,
      }
    : null;

  // ---- Criterion evaluation ----
  const lines: CriterionLine[] = [];

  // 1. Total trades (within month-equivalent band)
  lines.push({
    key: 'trade_count',
    label: 'Total swap trades',
    value: String(activity.totalSwaps),
    target: `${minTrades}-${maxTrades}`,
    status:
      activity.totalSwaps >= minTrades && activity.totalSwaps <= maxTrades ? 'pass' : 'fail',
  });

  // 2. Unique tokens
  lines.push({
    key: 'unique_tokens',
    label: 'Unique tokens traded',
    value: String(activity.uniqueTokens),
    target: `≥${config.thresholds.minUniqueTokens}`,
    status: activity.uniqueTokens >= config.thresholds.minUniqueTokens ? 'pass' : 'fail',
  });

  // 3. Avg hold
  const holdLine: CriterionLine = activity.averageHoldMinutes === null
    ? {
        key: 'avg_hold',
        label: 'Average hold time',
        value: 'N/A',
        target: `≥${config.thresholds.minAverageHoldTimeMinutes} min`,
        status: 'na',
      }
    : {
        key: 'avg_hold',
        label: 'Average hold time',
        value: `${Math.round(activity.averageHoldMinutes)} minutes`,
        target: `≥${config.thresholds.minAverageHoldTimeMinutes} min`,
        status:
          activity.averageHoldMinutes >= config.thresholds.minAverageHoldTimeMinutes ? 'pass' : 'fail',
      };
  lines.push(holdLine);

  // 4. Realized PnL
  const pnlLine: CriterionLine = pnl.totalClosed === 0 || pnl.realizedPnlUsd == null
    ? {
        key: 'realized_pnl',
        label: 'Realized PnL',
        value: 'N/A',
        target: `≥$${config.thresholds.minRealizedPnlUsd.toLocaleString()}`,
        status: 'na',
      }
    : {
        key: 'realized_pnl',
        label: 'Realized PnL',
        value: formatUsd(pnl.realizedPnlUsd),
        target: `≥$${config.thresholds.minRealizedPnlUsd.toLocaleString()}`,
        status: pnl.realizedPnlUsd >= config.thresholds.minRealizedPnlUsd ? 'pass' : 'fail',
      };
  lines.push(pnlLine);

  // 5. Win rate
  const winLine: CriterionLine = pnl.winRate === null
    ? {
        key: 'win_rate',
        label: 'Win rate',
        value: `N/A (${pnl.wins}W / ${pnl.losses}L / ${pnl.breakevens}BE on ${pnl.totalClosed} closed — need ≥5 decisive)`,
        target: `≥${(config.thresholds.minWinRate * 100).toFixed(0)}%`,
        status: 'na',
      }
    : {
        key: 'win_rate',
        label: 'Win rate',
        value: `${(pnl.winRate * 100).toFixed(0)}% (${pnl.wins}W / ${pnl.losses}L / ${pnl.breakevens}BE on ${pnl.totalClosed} closed)`,
        target: `≥${(config.thresholds.minWinRate * 100).toFixed(0)}%`,
        status: pnl.winRate >= config.thresholds.minWinRate ? 'pass' : 'fail',
      };
  lines.push(winLine);

  // 6. Funding source
  const fundingLine: CriterionLine = {
    key: 'funding',
    label: 'Funding source',
    value: funding.description,
    target: 'CEX-traceable',
    status: funding.ok ? 'pass' : funding.passInformational ? 'warn' : 'fail',
  };
  lines.push(fundingLine);

  // 7. Sniper analysis
  let sniperStatus: CriterionStatus;
  if (sniper.totalUniqueTokens === 0) sniperStatus = 'na';
  else if (sniper.sniperBuyPct > config.sniperDetection.warnIfSniperBuyPctAbove) sniperStatus = 'warn';
  else sniperStatus = 'pass';
  lines.push({
    key: 'sniper',
    label: 'Sniper buys',
    value:
      sniper.totalUniqueTokens === 0
        ? 'N/A'
        : `${sniper.sniperBuyCount} / ${sniper.totalUniqueTokens} (${(sniper.sniperBuyPct * 100).toFixed(0)}%)`,
    target: `≤${(config.sniperDetection.warnIfSniperBuyPctAbove * 100).toFixed(0)}%`,
    status: sniperStatus,
  });

  // ---- Verdict ----
  // criteriaTotal counts only criteria that returned a non-NA verdict.
  const evaluated = lines.filter((l) => l.status !== 'na');
  const passed = evaluated.filter((l) => l.status === 'pass' || l.status === 'warn').length;
  // The spec treats warn as "passed but flagged" for verdict counting.
  const criteriaTotal = Math.min(config.verdict.criteriaTotal, evaluated.length);
  const criteriaMet = passed;
  const verdict: 'PASS' | 'FAIL' =
    criteriaMet >= config.verdict.passIfCriteriaMetAtLeast ? 'PASS' : 'FAIL';

  // ---- Notes (recommendation line at the bottom of the report) ----
  const notes: string[] = [];
  if (sniperStatus === 'warn') {
    notes.push('Some sniper activity detected. Review manually.');
  }
  if (funding.passInformational && !funding.ok) {
    notes.push('Funding source not conclusively traced — counted as pass-by-default.');
  }
  if (pnl.pricingGaps > 0) {
    notes.push(
      `${pnl.pricingGaps} token${pnl.pricingGaps === 1 ? '' : 's'} had missing historical SOL prices; PnL for those tokens excluded from totals.`
    );
  }

  // ---- Render ----
  const rendered = renderText({
    walletAddress,
    lookbackDays,
    lines,
    pnl,
    biggestWin,
    biggestLoss,
    funding,
    sniper,
    verdict,
    criteriaMet,
    criteriaTotal,
    notes,
  });

  return {
    walletAddress,
    runAt: Date.now(),
    lookbackDays,
    verdict,
    criteriaMet,
    criteriaTotal,
    realizedPnlUsd: pnl.totalClosed === 0 ? null : pnl.realizedPnlUsd,
    winRate: pnl.winRate,
    totalTrades: activity.totalSwaps,
    uniqueTokens: activity.uniqueTokens,
    avgHoldMinutes: activity.averageHoldMinutes,
    fundingSource: funding.description,
    sniperBuyPct: sniper.totalUniqueTokens === 0 ? null : sniper.sniperBuyPct,
    perToken: pnl.perToken,
    biggestWin,
    biggestLoss,
    pricingGaps: pnl.pricingGaps,
    notes,
    cashMovements,
    text: '```\n' + rendered + '\n```',
    plain: rendered,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

interface RenderArgs {
  walletAddress: string;
  lookbackDays: number;
  lines: CriterionLine[];
  pnl: PnlResult;
  biggestWin: { mint: string; symbol: string | null; pnlUsd: number } | null;
  biggestLoss: { mint: string; symbol: string | null; pnlUsd: number } | null;
  funding: FundingResult;
  sniper: SniperResult;
  verdict: 'PASS' | 'FAIL';
  criteriaMet: number;
  criteriaTotal: number;
  notes: string[];
}

function renderText(a: RenderArgs): string {
  const sep = '═══════════════════════════════════════════════';
  const out: string[] = [];

  out.push(sep);
  out.push(`WALLET: ${shortAddress(a.walletAddress)}`);
  out.push(`Lookback: Last ${a.lookbackDays} days`);
  out.push(sep);
  out.push('');

  out.push('📊 Trading Activity');
  for (const k of ['trade_count', 'unique_tokens', 'avg_hold']) {
    const l = a.lines.find((x) => x.key === k)!;
    out.push(`  ${l.label}: ${l.value.padEnd(28)} ${statusIcon(l.status)} (target: ${l.target})`);
  }
  out.push('');

  out.push('💰 Performance');
  for (const k of ['realized_pnl', 'win_rate']) {
    const l = a.lines.find((x) => x.key === k)!;
    out.push(`  ${l.label}: ${l.value.padEnd(28)} ${statusIcon(l.status)} (target: ${l.target})`);
  }
  if (a.biggestWin) {
    out.push(
      `  Biggest win: ${formatUsd(a.biggestWin.pnlUsd)} on ${tokenLabel(a.biggestWin)}`
    );
  }
  if (a.biggestLoss) {
    out.push(
      `  Biggest loss: ${formatUsd(a.biggestLoss.pnlUsd)} on ${tokenLabel(a.biggestLoss)}`
    );
  }
  out.push('');

  out.push('🏦 Funding Source');
  {
    const l = a.lines.find((x) => x.key === 'funding')!;
    out.push(`  Funded by: ${l.value} ${statusIcon(l.status)}`);
  }
  out.push('');

  out.push('🎯 Sniper Analysis');
  {
    const l = a.lines.find((x) => x.key === 'sniper')!;
    out.push(`  Sniper buys: ${l.value} ${statusIcon(l.status)}`);
    if (l.status === 'warn') {
      out.push(`  Note: Some sniper activity detected. Review manually.`);
    }
    if (a.sniper.unresolvedTokens > 0) {
      out.push(`  (${a.sniper.unresolvedTokens} mint${a.sniper.unresolvedTokens === 1 ? '' : 's'} could not be timestamped)`);
    }
  }
  out.push('');

  out.push(sep);
  const verdictIcon = a.verdict === 'PASS' ? '✅ PASS' : '❌ FAIL';
  out.push(`VERDICT: ${verdictIcon} (${a.criteriaMet}/${a.criteriaTotal} criteria met)`);
  if (a.notes.length > 0) {
    for (const n of a.notes) out.push(n);
  } else if (a.verdict === 'PASS') {
    out.push('Recommended for tracking.');
  }
  out.push(sep);

  return out.join('\n');
}

function statusIcon(s: CriterionStatus): string {
  switch (s) {
    case 'pass':
      return '✅';
    case 'fail':
      return '❌';
    case 'warn':
      return '⚠️';
    case 'na':
      return '➖';
  }
}

function tokenLabel(t: { mint: string; symbol: string | null }): string {
  return t.symbol ? `$${t.symbol}` : shortAddress(t.mint);
}

function formatUsd(n: number): string {
  const abs = Math.abs(n);
  const fixed = abs >= 1000 ? Math.round(abs).toLocaleString() : abs.toFixed(2);
  return `${n < 0 ? '-' : ''}$${fixed}`;
}

async function safeSymbol(mint: string): Promise<string | null> {
  try {
    const info = await getTokenInfo(mint);
    return info.symbol;
  } catch {
    return null;
  }
}
