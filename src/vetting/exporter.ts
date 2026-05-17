/**
 * Vetting export file generators.
 *
 * exportSingleTxt(report) -> writes a .txt to data/exports/ and returns its path.
 *   Format: the formatted plain-text report, then a JSON appendix.
 *
 * exportBatch(reports) -> writes BOTH:
 *   - vetting-batch-<ts>.csv (summary table)
 *   - vetting-batch-<ts>.json (full structured data)
 *
 * Filenames are timestamped to make sequential exports easy to track.
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger';
import type { VettingReport } from './report';
import type { VettingHistoryRow } from './runner';

function ts(): string {
  // 2026-05-15T10-32-00 (filesystem-safe ISO).
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function shortAddrForFile(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 6)}${addr.slice(-4)}` : addr;
}

export function exportSingleTxt(report: VettingReport, exportsDir: string): string {
  ensureDir(exportsDir);
  const filename = `vet-${shortAddrForFile(report.walletAddress)}-${ts()}.txt`;
  const filepath = path.join(exportsDir, filename);

  const out: string[] = [];
  out.push(report.plain);
  out.push('');
  out.push('--- JSON APPENDIX ---');
  out.push(
    JSON.stringify(
      {
        walletAddress: report.walletAddress,
        runAt: new Date(report.runAt).toISOString(),
        lookbackDays: report.lookbackDays,
        verdict: report.verdict,
        criteriaMet: report.criteriaMet,
        criteriaTotal: report.criteriaTotal,
        realizedPnlUsd: report.realizedPnlUsd,
        winRate: report.winRate,
        totalTrades: report.totalTrades,
        uniqueTokens: report.uniqueTokens,
        avgHoldMinutes: report.avgHoldMinutes,
        fundingSource: report.fundingSource,
        sniperBuyPct: report.sniperBuyPct,
        biggestWin: report.biggestWin,
        biggestLoss: report.biggestLoss,
        pricingGaps: report.pricingGaps,
        notes: report.notes,
        perToken: report.perToken,
      },
      null,
      2
    )
  );
  fs.writeFileSync(filepath, out.join('\n'), 'utf8');
  logger.info('Wrote single-wallet export', { file: filepath });
  return filepath;
}

export interface BatchExportPaths {
  csvPath: string;
  jsonPath: string;
}

/**
 * Build CSV + JSON from history rows. Used by /exportbatch with the
 * last-24h rows from vetting_results (which already have the structured
 * data inside raw_report_json).
 */
export function exportBatch(rows: VettingHistoryRow[], exportsDir: string): BatchExportPaths {
  ensureDir(exportsDir);
  const stamp = ts();
  const csvPath = path.join(exportsDir, `vetting-batch-${stamp}.csv`);
  const jsonPath = path.join(exportsDir, `vetting-batch-${stamp}.json`);

  // -- CSV --
  const csvHeader = [
    'wallet',
    'verdict',
    'criteria_met',
    'criteria_total',
    'realized_pnl_usd',
    'win_rate',
    'total_trades',
    'unique_tokens',
    'avg_hold_minutes',
    'funding_source',
    'sniper_buy_pct',
    'run_at',
  ].join(',');
  const csvRows = rows.map((r) =>
    [
      csvCell(r.wallet_address),
      csvCell(r.verdict),
      r.criteria_met,
      r.criteria_total,
      r.realized_pnl_usd ?? '',
      r.win_rate ?? '',
      r.total_trades ?? '',
      r.unique_tokens ?? '',
      r.avg_hold_minutes ?? '',
      csvCell(r.funding_source ?? ''),
      r.sniper_buy_pct ?? '',
      new Date(r.run_at).toISOString(),
    ].join(',')
  );
  fs.writeFileSync(csvPath, [csvHeader, ...csvRows].join('\n'), 'utf8');

  // -- JSON --
  const jsonOut = rows.map((r) => {
    let extra: Record<string, unknown> = {};
    if (r.raw_report_json) {
      try {
        extra = JSON.parse(r.raw_report_json) as Record<string, unknown>;
      } catch {
        /* swallow */
      }
    }
    return {
      walletAddress: r.wallet_address,
      runAt: new Date(r.run_at).toISOString(),
      verdict: r.verdict,
      criteriaMet: r.criteria_met,
      criteriaTotal: r.criteria_total,
      realizedPnlUsd: r.realized_pnl_usd,
      winRate: r.win_rate,
      totalTrades: r.total_trades,
      uniqueTokens: r.unique_tokens,
      avgHoldMinutes: r.avg_hold_minutes,
      fundingSource: r.funding_source,
      sniperBuyPct: r.sniper_buy_pct,
      ...extra,
    };
  });
  fs.writeFileSync(jsonPath, JSON.stringify(jsonOut, null, 2), 'utf8');

  logger.info('Wrote batch export', { csv: csvPath, json: jsonPath, count: rows.length });
  return { csvPath, jsonPath };
}

function csvCell(s: string): string {
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
