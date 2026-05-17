/**
 * Message formatters.
 *
 * Phase A includes only the formatters needed by /start, /help, /status.
 * Vetting report and alert formatters land in Phase B / C.
 */

import type { AppConfig } from '../config';
import type { StatusCounts } from '../db';
import type { VettingHistoryRow } from '../vetting/runner';

export function formatStart(): string {
  return [
    '*Solana Wallet Tracker & Vetting Bot*',
    '',
    'Online. Vet wallets, track them live, and journal alerts to Google Sheets.',
    '',
    'Type /help for the command list.',
  ].join('\n');
}

export function formatHelp(): string {
  return [
    '*Commands*',
    '',
    '_General_',
    '`/start` — welcome message',
    '`/help` — this list',
    '`/status` — tracking + alert summary',
    '',
    '_Vetting (Phase B)_',
    '`/vet <wallet>` — vet a single wallet',
    '`/vetbatch` — vet up to 20 at once',
    '`/vethistory <wallet>` — last 5 vetting runs',
    '`/export <wallet>` — export latest report (.txt)',
    '`/exportbatch` — export last-24h batch as .csv + .json',
    '',
    '_Tracking (Phase C)_',
    '`/wallets` — list tracked',
    '`/addwallet <addr> <nick>` — add to tracking',
    '`/removewallet <addr>` — remove',
    '`/pausewallet <addr>` — mute alerts for one wallet',
    '`/resumewallet <addr>` — unmute',
    '',
    '_Alert control_',
    '`/pause` — silence all alerts',
    '`/resume` — re-enable all alerts',
    '`/recent [N]` — last N alerts',
    '',
    '_Admin_',
    '`/syncwebhook` — re-register Helius webhook',
    '`/sheetstest` — write a test row to Google Sheets',
    '`/logs [N]` — last N log lines (default 20)',
  ].join('\n');
}

export function formatStatus(counts: StatusCounts, config: AppConfig): string {
  const last =
    counts.lastAlertAt === null
      ? 'never'
      : formatRelativeTime(counts.lastAlertAt) +
        ` (${formatLocal(counts.lastAlertAt, config.runtime.displayTimezone)})`;

  return [
    '*Status*',
    '',
    `Tracked wallets:  *${counts.trackedWallets}*`,
    `Alerts (24h):     *${counts.alertsToday}*`,
    `Alerts (7d):      *${counts.alertsThisWeek}*`,
    `Last alert:       ${last}`,
    `Alerts paused:    ${counts.paused ? '🔕 yes' : '🔔 no'}`,
    `Phase:            *A — foundation*`,
    `Webhook URL:      ${escapeMd(config.helius.webhookUrl)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

export function formatRelativeTime(epochMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

/**
 * Format a UTC ms timestamp in the user's display TZ (default Africa/Lagos).
 * Returns ISO-like "YYYY-MM-DD HH:mm" — easier to read than the default locale.
 */
export function formatLocal(epochMs: number, tz: string): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  // en-CA gives us YYYY-MM-DD already; replace the comma separator.
  return fmt.format(new Date(epochMs)).replace(',', '');
}

// ---------------------------------------------------------------------------
// Markdown escaping (for Telegram's "Markdown" — NOT MarkdownV2)
// ---------------------------------------------------------------------------

export function escapeMd(s: string): string {
  // Telegram's legacy Markdown reserves: _ * ` [
  return s.replace(/([_*`\[])/g, '\\$1');
}

/** Truncate a base58 wallet to "ABCD...WXYZ" form. */
export function shortenAddress(addr: string): string {
  if (addr.length <= 10) return addr;
  return `${addr.slice(0, 4)}...${addr.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Vetting history (one Markdown message)
// ---------------------------------------------------------------------------

export function formatVetHistory(
  walletAddress: string,
  rows: VettingHistoryRow[],
  config: AppConfig
): string {
  const lines: string[] = [];
  lines.push(`*Vetting history* — \`${shortenAddress(walletAddress)}\``);
  lines.push('');
  for (const r of rows) {
    const ts = formatLocal(r.run_at, config.runtime.displayTimezone);
    const verdict = r.verdict === 'PASS' ? '✅ PASS' : '❌ FAIL';
    const pnl = r.realized_pnl_usd === null ? 'N/A' : formatUsdShort(r.realized_pnl_usd);
    const wr =
      r.win_rate === null
        ? 'N/A'
        : `${(r.win_rate * 100).toFixed(0)}%`;
    lines.push(
      `${ts}  ${verdict}  *${r.criteria_met}/${r.criteria_total}*  PnL ${pnl}  WR ${wr}  trades ${r.total_trades ?? 0}`
    );
  }
  return lines.join('\n');
}

function formatUsdShort(n: number): string {
  const abs = Math.abs(n);
  const out = abs >= 1000 ? `$${Math.round(abs).toLocaleString()}` : `$${abs.toFixed(0)}`;
  return n < 0 ? `-${out}` : out;
}

// ---------------------------------------------------------------------------
// Alert formatters (Phase C)
// ---------------------------------------------------------------------------

export interface AlertFormatArgs {
  action: 'BUY' | 'SELL';
  walletNickname: string;
  walletAddress: string;
  tokenName: string | null;
  tokenSymbol: string | null;
  tokenAddress: string;
  solAmount: number;
  usdValue: number | null;
  tokenPrice: number | null;
  marketCap: number | null;
  liquidity: number | null;
  blockTime: number; // unix seconds
  /** For sells: realized PnL on this token from prior tracked alerts. */
  realizedPnl?: {
    pnlUsd: number;
    pnlPct: number;
    holdSeconds: number;
  };
}

export function formatAlert(a: AlertFormatArgs): string {
  if (a.action === 'BUY') return formatBuyAlert(a);
  return formatSellAlert(a);
}

function formatBuyAlert(a: AlertFormatArgs): string {
  const lines: string[] = [];
  lines.push('🟢 BUY DETECTED');
  lines.push('');
  lines.push(`Wallet: ${a.walletNickname} (${shortenAddress(a.walletAddress)})`);
  lines.push(`Token: ${tokenLabel(a.tokenSymbol)}${a.tokenName ? ` (${a.tokenName})` : ''}`);
  lines.push(`Contract: ${shortenAddress(a.tokenAddress)}`);
  lines.push('');
  lines.push(`Amount: ${a.solAmount.toFixed(4)} SOL${a.usdValue !== null ? ` (${formatUsdShort(a.usdValue)})` : ''}`);
  lines.push(`Price: ${formatPrice(a.tokenPrice)}`);
  lines.push(`Market Cap: ${formatBigUsd(a.marketCap)}`);
  lines.push(`Liquidity: ${formatBigUsd(a.liquidity)}`);
  lines.push('');
  lines.push(`⏰ ${formatRelativeTime(a.blockTime * 1000)}`);
  return lines.join('\n');
}

function formatSellAlert(a: AlertFormatArgs): string {
  const lines: string[] = [];
  lines.push('🔴 SELL DETECTED');
  lines.push('');
  lines.push(`Wallet: ${a.walletNickname} (${shortenAddress(a.walletAddress)})`);
  lines.push(`Token: ${tokenLabel(a.tokenSymbol)}`);
  lines.push(
    `Amount: ${a.solAmount.toFixed(4)} SOL out${a.usdValue !== null ? ` (${formatUsdShort(a.usdValue)})` : ''}`
  );
  lines.push('');
  if (a.realizedPnl) {
    const sign = a.realizedPnl.pnlUsd >= 0 ? '+' : '';
    const pctSign = a.realizedPnl.pnlPct >= 0 ? '+' : '';
    lines.push(
      `Wallet's realized PnL on ${tokenLabel(a.tokenSymbol)}: ${sign}${formatUsdShort(a.realizedPnl.pnlUsd)} (${pctSign}${a.realizedPnl.pnlPct.toFixed(1)}%)`
    );
    lines.push(`Hold time: ${formatDuration(a.realizedPnl.holdSeconds)}`);
    lines.push('');
  }
  lines.push(`⏰ ${formatRelativeTime(a.blockTime * 1000)}`);
  return lines.join('\n');
}

function tokenLabel(symbol: string | null): string {
  return symbol ? `$${symbol}` : '$UNKNOWN';
}

function formatBigUsd(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${(n / 1_000).toFixed(0)}k`;
  return `$${n.toFixed(2)}`;
}

function formatPrice(n: number | null): string {
  if (n === null || !Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(4)}`;
  if (n >= 0.000001) return `$${n.toFixed(8)}`;
  return `$${n.toExponential(2)}`;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

// ---------------------------------------------------------------------------
// /wallets (tracked-wallet list)
// ---------------------------------------------------------------------------

export function formatTrackedWallets(
  rows: Array<{ address: string; nickname: string; active: number; added_at: number; notes: string | null }>,
  tz: string
): string {
  if (rows.length === 0) return 'No wallets tracked yet. Use `/addwallet <address> <nickname>` to add one.';
  const lines: string[] = [`*Tracked wallets* (${rows.length})`, ''];
  for (const w of rows) {
    const status = w.active === 1 ? '🟢' : '⏸';
    lines.push(
      `${status} *${escapeMd(w.nickname)}* \`${shortenAddress(w.address)}\` — added ${formatLocal(w.added_at, tz)}`
    );
    if (w.notes) lines.push(`   _${escapeMd(w.notes)}_`);
  }
  lines.push('');
  lines.push('🟢 active   ⏸ paused');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// /recent (last N alerts)
// ---------------------------------------------------------------------------

export function formatRecentAlerts(
  rows: Array<{
    signature: string;
    wallet_address: string;
    action: 'BUY' | 'SELL';
    token_symbol: string | null;
    sol_amount: number | null;
    usd_value: number | null;
    fired_at: number;
  }>,
  walletNicknames: Map<string, string>,
  tz: string
): string {
  if (rows.length === 0) return 'No alerts in history yet.';
  const lines: string[] = [`*Recent alerts* (${rows.length})`, ''];
  for (const r of rows) {
    const nick = walletNicknames.get(r.wallet_address) ?? shortenAddress(r.wallet_address);
    const icon = r.action === 'BUY' ? '🟢' : '🔴';
    const sym = r.token_symbol ? `$${escapeMd(r.token_symbol)}` : 'UNK';
    const sol = r.sol_amount !== null ? r.sol_amount.toFixed(3) : '?';
    const usd = r.usd_value !== null ? formatUsdShort(r.usd_value) : '?';
    lines.push(
      `${icon} *${escapeMd(nick)}* ${sym} ${sol} SOL (${usd}) — ${formatRelativeTime(r.fired_at)}`
    );
  }
  return lines.join('\n');
}
