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
    '_KOL & coordination (Phase D)_',
    '`/addkol <addr> <nick> [@twitter]` — add KOL wallet',
    '`/kols` — list KOL wallets',
    '`/removekol <addr>` — remove KOL',
    '`/identifykol <addr>` — KOL fingerprint check',
    '`/coordhistory [days]` — recent coordination alerts',
    '`/watched` — currently watched tokens',
    '`/unwatch <token>` — stop watching a token',
    '`/mutecoord [hours]` — mute coordination alerts',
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
  rows: Array<{
    address: string;
    nickname: string;
    active: number;
    added_at: number;
    notes: string | null;
    category?: 'trader' | 'kol';
  }>,
  tz: string
): string {
  if (rows.length === 0) return 'No wallets tracked yet. Use `/addwallet <address> <nickname>` (or `/addkol`) to add one.';
  const lines: string[] = [`*Tracked wallets* (${rows.length})`, ''];
  for (const w of rows) {
    const status = w.active === 1 ? '🟢' : '⏸';
    const badge = w.category === 'kol' ? ' 🎤' : ' 👤';
    lines.push(
      `${status}${badge} *${escapeMd(w.nickname)}* \`${shortenAddress(w.address)}\` — added ${formatLocal(w.added_at, tz)}`
    );
    if (w.notes) lines.push(`   _${escapeMd(w.notes)}_`);
  }
  lines.push('');
  lines.push('🟢 active   ⏸ paused   👤 trader   🎤 KOL');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Phase D — coordination + receipt + identifykol formatters
// ---------------------------------------------------------------------------

export interface CoordinationAlertArgs {
  tokenSymbol: string | null;
  tokenName: string | null;
  tokenAddress: string;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  tokenAgeSeconds: number | null;
  walletCount: number;
  walletLines: string[]; // one line per KOL: "@handle (nickname)"
  firstReceiptAt: number; // unix ms
  lastReceiptAt: number;
  displayTimezone: string;
}

export function formatCoordinationAlert(a: CoordinationAlertArgs): string {
  const lines: string[] = [];
  lines.push('🚨 KOL COORDINATION DETECTED');
  lines.push('');
  lines.push(`Token: ${tokenLabel(a.tokenSymbol)}${a.tokenName ? ` (${a.tokenName})` : ''}`);
  lines.push(`Contract: ${shortenAddress(a.tokenAddress)}`);
  lines.push(`Market Cap: ${formatBigUsd(a.marketCapUsd)}`);
  lines.push(`Liquidity: ${formatBigUsd(a.liquidityUsd)}`);
  if (a.tokenAgeSeconds !== null) {
    lines.push(`Age: ${formatDuration(a.tokenAgeSeconds)}`);
  }
  lines.push('');
  const spanSec = Math.max(0, Math.floor((a.lastReceiptAt - a.firstReceiptAt) / 1000));
  lines.push(`📊 ${a.walletCount} KOL wallets received this token in the last ${formatDuration(spanSec)}:`);
  for (const l of a.walletLines) lines.push(`- ${l}`);
  lines.push('');
  lines.push(
    `Window: ${formatHm(a.firstReceiptAt, a.displayTimezone)} → ${formatHm(a.lastReceiptAt, a.displayTimezone)} (${a.displayTimezone.replace('Africa/', '')} time)`
  );
  return lines.join('\n');
}

export interface ReceiptAlertArgs {
  walletNickname: string;
  walletAddress: string;
  tokenName: string | null;
  tokenSymbol: string | null;
  tokenAddress: string;
  amount: number;
  fromAddress: string | null;
  blockTime: number;
}

export function formatReceiptAlert(a: ReceiptAlertArgs): string {
  const lines: string[] = [];
  lines.push('🎁 KOL RECEIPT');
  lines.push('');
  lines.push(`KOL: ${a.walletNickname} (${shortenAddress(a.walletAddress)})`);
  lines.push(`Token: ${tokenLabel(a.tokenSymbol)}${a.tokenName ? ` (${a.tokenName})` : ''}`);
  lines.push(`Contract: ${shortenAddress(a.tokenAddress)}`);
  lines.push(`Amount: ${a.amount.toLocaleString()} tokens`);
  if (a.fromAddress) lines.push(`From: ${shortenAddress(a.fromAddress)}`);
  lines.push('');
  lines.push(`⏰ ${formatRelativeTime(a.blockTime * 1000)}`);
  return lines.join('\n');
}

export function formatKolExitAlert(a: {
  walletNickname: string;
  walletAddress: string;
  tokenSymbol: string | null;
  tokenAddress: string;
  solAmount: number;
  usdValue: number | null;
  blockTime: number;
}): string {
  const lines: string[] = [];
  lines.push('🚪 KOL EXIT — watched token');
  lines.push('');
  lines.push(`KOL: ${a.walletNickname} (${shortenAddress(a.walletAddress)})`);
  lines.push(`Token: ${tokenLabel(a.tokenSymbol)}`);
  lines.push(`Sold for: ${a.solAmount.toFixed(4)} SOL${a.usdValue !== null ? ` (${formatBigUsd(a.usdValue)})` : ''}`);
  lines.push('');
  lines.push('⚠️ Watched-token KOL exit. Consider taking profit.');
  lines.push('');
  lines.push(`⏰ ${formatRelativeTime(a.blockTime * 1000)}`);
  return lines.join('\n');
}

export function formatEscalationAlert(a: {
  tokenSymbol: string | null;
  tokenAddress: string;
  newCount: number;
  totalCount: number;
  spanSeconds: number;
}): string {
  return [
    `📈 COORDINATION ESCALATING — ${tokenLabel(a.tokenSymbol)}`,
    '',
    `${a.newCount} more KOL${a.newCount === 1 ? '' : 's'} just received this token`,
    `Total wallets now: ${a.totalCount} over ${formatDuration(a.spanSeconds)}`,
    '',
    `Contract: ${shortenAddress(a.tokenAddress)}`,
  ].join('\n');
}

export function formatMcThresholdAlert(a: {
  tokenSymbol: string | null;
  tokenAddress: string;
  multiplier: number;
  initialMc: number;
  currentMc: number;
}): string {
  return [
    `🚀 ${a.multiplier}x — ${tokenLabel(a.tokenSymbol)}`,
    '',
    `Market cap: ${formatBigUsd(a.initialMc)} → ${formatBigUsd(a.currentMc)}`,
    `Contract: ${shortenAddress(a.tokenAddress)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// /kols, /watched, /identifykol formatters
// ---------------------------------------------------------------------------

export function formatKolList(
  rows: Array<{
    address: string;
    nickname: string;
    notes: string | null;
    last_active_at: number | null;
    active: number;
    added_at: number;
  }>,
  tz: string
): string {
  if (rows.length === 0) {
    return 'No KOL wallets tracked yet. Use `/addkol <address> <nickname> [@twitter]`.';
  }
  const lines: string[] = [`*KOL wallets* (${rows.length})`, ''];
  for (const w of rows) {
    const status = w.active === 1 ? '🟢' : '⏸';
    const tw = parseTwitterFromNotes(w.notes);
    const last = w.last_active_at
      ? formatRelativeTime(w.last_active_at)
      : 'never';
    lines.push(
      `${status} *${escapeMd(w.nickname)}*${tw ? ` (${escapeMd(tw)})` : ''} \`${shortenAddress(w.address)}\``
    );
    lines.push(`   last active: ${last}   added: ${formatLocal(w.added_at, tz)}`);
  }
  return lines.join('\n');
}

export function formatWatchedTokens(
  rows: Array<{
    token_address: string;
    token_symbol: string | null;
    watched_since: number;
    expires_at: number;
    initial_market_cap: number | null;
    highest_mc_seen: number | null;
  }>,
  tz: string
): string {
  if (rows.length === 0) return 'No watched tokens.';
  const lines: string[] = [`*Watched tokens* (${rows.length})`, ''];
  for (const w of rows) {
    const remainingSec = Math.max(0, Math.floor((w.expires_at - Date.now()) / 1000));
    lines.push(
      `${tokenLabel(w.token_symbol)} \`${shortenAddress(w.token_address)}\` — expires in ${formatDuration(remainingSec)}`
    );
    if (w.initial_market_cap && w.highest_mc_seen) {
      const x = w.highest_mc_seen / w.initial_market_cap;
      lines.push(`   MC ${formatBigUsd(w.initial_market_cap)} → peak ${formatBigUsd(w.highest_mc_seen)}  (${x.toFixed(2)}x)`);
    }
    lines.push(`   started ${formatLocal(w.watched_since, tz)}`);
  }
  return lines.join('\n');
}

export function formatCoordHistory(
  rows: Array<{
    id: number;
    token_address: string;
    token_symbol: string | null;
    wallet_count: number;
    first_receipt_at: number;
    last_receipt_at: number;
    fired_at: number;
  }>,
  tz: string
): string {
  if (rows.length === 0) return 'No coordination alerts in that window.';
  const lines: string[] = [`*Coordination history* (${rows.length})`, ''];
  for (const r of rows) {
    if (r.token_address === 'GLOBAL_MUTE') continue; // hide mute markers
    const span = formatDuration(Math.floor((r.last_receipt_at - r.first_receipt_at) / 1000));
    lines.push(
      `${tokenLabel(r.token_symbol)} — *${r.wallet_count}* KOL${r.wallet_count === 1 ? '' : 's'}, span ${span}`
    );
    lines.push(
      `   \`${shortenAddress(r.token_address)}\`  fired ${formatRelativeTime(r.fired_at)} (${formatLocal(r.fired_at, tz)})`
    );
  }
  return lines.join('\n');
}

export interface IdentifyKolReport {
  walletAddress: string;
  totalUniqueTokens: number;
  didntBuyCount: number;
  didntBuyPct: number; // 0..1
  swapTokenCount: number;
  recentReceiptSamples: Array<{ symbol: string | null; amount: number }>;
  verdict: 'kol' | 'suspicious' | 'trader';
}

export function formatIdentifyKol(r: IdentifyKolReport): string {
  const verdictLine =
    r.verdict === 'kol'
      ? '🎯 Likely KOL / allocation wallet (>60% didn\'t-buy)'
      : r.verdict === 'suspicious'
      ? '⚠️ Suspicious — possible alt-wallet operator (30–60% didn\'t-buy)'
      : '👤 Genuine trader (<30% didn\'t-buy)';
  const lines: string[] = [];
  const sep = '═══════════════════════════════════════════════';
  lines.push(sep);
  lines.push(`KOL FINGERPRINT: ${shortenAddress(r.walletAddress)}`);
  lines.push(sep);
  lines.push('');
  lines.push(`Total unique tokens (30d): ${r.totalUniqueTokens}`);
  lines.push(`  ↳ Tokens bought via swap:     ${r.swapTokenCount}`);
  lines.push(`  ↳ Tokens received (no buy):   ${r.didntBuyCount}`);
  lines.push(`Didn't-buy rate: ${(r.didntBuyPct * 100).toFixed(1)}%`);
  lines.push('');
  if (r.recentReceiptSamples.length > 0) {
    lines.push('Recent free receipts:');
    for (const s of r.recentReceiptSamples.slice(0, 5)) {
      lines.push(`  • ${s.symbol ?? '???'}  ${s.amount.toLocaleString()} tokens`);
    }
    lines.push('');
  }
  lines.push(sep);
  lines.push(verdictLine);
  lines.push(sep);
  return '```\n' + lines.join('\n') + '\n```';
}

// ---------------------------------------------------------------------------
// Small helpers used by Phase D formatters
// ---------------------------------------------------------------------------

function parseTwitterFromNotes(notes: string | null): string | null {
  if (!notes) return null;
  const m = /twitter:(@?\S+)/i.exec(notes);
  return m ? m[1] : null;
}

function formatHm(epochMs: number, tz: string): string {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return fmt.format(new Date(epochMs));
}

// Re-export private helpers for Phase D modules to reuse.
export { formatBigUsd as _formatBigUsd, formatDuration as _formatDuration };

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
