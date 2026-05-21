/**
 * Watched-token lifecycle (Phase D.3).
 *
 *  startWatching(token, alertId)   — Add row to watched_tokens with
 *                                     expires_at = now + watchDurationHours.
 *
 *  stopWatching(token)             — Remove row early (user /unwatch).
 *
 *  isTokenWatched(token)           — Fast bool check used by the dispatcher
 *                                     to decide whether to fire follow-on
 *                                     alerts (KOL exit, escalation).
 *
 *  noteEscalation(token, now)      — When a new KOL receipt comes in for a
 *                                     watched token, returns counts so the
 *                                     dispatcher can format the escalation.
 *
 *  startWatcherLoop(config)        — setInterval(mcPollIntervalMinutes) that
 *                                     polls market cap for each watched
 *                                     token, fires multiplier-threshold
 *                                     alerts (2x / 5x / 10x by default),
 *                                     and sweeps expired rows.
 */

import { getDb, type WatchedTokenRow } from '../db';
import { logger } from '../utils/logger';
import { getTokenInfo } from '../metadata/token';
import { broadcast } from '../telegram/bot';
import { formatMcThresholdAlert } from '../telegram/formatters';
import type { CoordinationConfig } from '../config';

let _pollTimer: NodeJS.Timeout | null = null;
let _config: CoordinationConfig | null = null;

// Where threshold/MC alerts are sent. Defaults to the live bot's broadcast.
// scripts/test-mc-threshold.ts swaps in a send-only (polling:false) client so
// the smoke test never opens a second long-poll against Telegram (which would
// 409 against a running bot).
type Broadcaster = (text: string) => Promise<void>;
let _broadcast: Broadcaster = broadcast;

/**
 * Test/ops hook: override the broadcast sink. Pass nothing to restore the
 * default live-bot broadcaster. Only the smoke test uses this.
 */
export function setWatcherBroadcaster(fn?: Broadcaster): void {
  _broadcast = fn ?? broadcast;
}

export function startWatcherLoop(config: CoordinationConfig): void {
  _config = config;
  const intervalMs = Math.max(60_000, config.mcPollIntervalMinutes * 60 * 1000);
  _pollTimer = setInterval(() => {
    pollOnce().catch((err) => {
      logger.error('watcher poll error', { error: (err as Error).message });
    });
  }, intervalMs);
  _pollTimer.unref?.();
  logger.info('Watched-token poller started', { everyMin: config.mcPollIntervalMinutes });
}

export function stopWatcherLoop(): void {
  if (_pollTimer) {
    clearInterval(_pollTimer);
    _pollTimer = null;
  }
}

/**
 * Test/ops hook: run exactly one poll pass on demand (no interval). Sets the
 * module config if the loop isn't already running, then performs a full sweep —
 * expiry + MC-threshold checks for every watched token. Threshold alerts go out
 * through the active broadcaster (see setWatcherBroadcaster). Used by
 * scripts/test-mc-threshold.ts.
 */
export async function runWatcherPollOnce(config?: CoordinationConfig): Promise<void> {
  if (config) _config = config;
  await pollOnce();
}

export function startWatching(args: {
  tokenAddress: string;
  tokenSymbol: string | null;
  alertId: number | null;
  watchDurationHours: number;
  initialMarketCap: number | null;
}): WatchedTokenRow {
  const now = Date.now();
  const expiresAt = now + args.watchDurationHours * 60 * 60 * 1000;
  getDb()
    .prepare(
      `INSERT INTO watched_tokens
        (token_address, token_symbol, watched_since, coordination_alert_id,
         expires_at, initial_market_cap, highest_mc_seen, thresholds_hit)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]')
       ON CONFLICT(token_address) DO UPDATE SET
         expires_at = excluded.expires_at,
         coordination_alert_id = excluded.coordination_alert_id`
    )
    .run(
      args.tokenAddress,
      args.tokenSymbol,
      now,
      args.alertId,
      expiresAt,
      args.initialMarketCap,
      args.initialMarketCap
    );
  return getWatched(args.tokenAddress)!;
}

export function stopWatching(tokenAddress: string): boolean {
  const r = getDb()
    .prepare(`DELETE FROM watched_tokens WHERE token_address = ?`)
    .run(tokenAddress);
  return r.changes > 0;
}

export function getWatched(tokenAddress: string): WatchedTokenRow | null {
  return (
    getDb()
      .prepare<[string], WatchedTokenRow>(
        `SELECT * FROM watched_tokens WHERE token_address = ?`
      )
      .get(tokenAddress) ?? null
  );
}

export function getAllWatched(): WatchedTokenRow[] {
  return getDb()
    .prepare<[number], WatchedTokenRow>(
      `SELECT * FROM watched_tokens WHERE expires_at > ? ORDER BY watched_since DESC`
    )
    .all(Date.now());
}

export function isTokenWatched(tokenAddress: string): boolean {
  const row = getDb()
    .prepare<[string, number], { c: number }>(
      `SELECT COUNT(*) AS c FROM watched_tokens WHERE token_address = ? AND expires_at > ?`
    )
    .get(tokenAddress, Date.now());
  return (row?.c ?? 0) > 0;
}

/**
 * Called when a new KOL receipt lands for a watched token. Returns the
 * current total unique-wallet count for this token within the original
 * coordination window (extended forward to now), the span in seconds, and
 * how many NEW wallets have joined since the last call.
 *
 * For simplicity we just look at total unique wallets in token_allocations
 * for this token over the full duration since the watch started. The
 * dispatcher decides whether to actually surface the escalation alert
 * (e.g. don't spam on every single new receipt — Phase D.3 polish could
 * add a minimum delta).
 */
export function noteEscalation(
  tokenAddress: string,
  newReceiptAtMs: number
): { totalCount: number; spanSeconds: number; newCount: number } {
  const watched = getWatched(tokenAddress);
  if (!watched) return { totalCount: 0, spanSeconds: 0, newCount: 0 };

  const rows = getDb()
    .prepare<[string, number], { wallet_address: string; received_at: number }>(
      `SELECT wallet_address, received_at FROM token_allocations
       WHERE token_address = ? AND received_at >= ?
       ORDER BY received_at ASC`
    )
    .all(tokenAddress, watched.watched_since);

  if (rows.length === 0) return { totalCount: 0, spanSeconds: 0, newCount: 0 };

  const unique = new Set(rows.map((r) => r.wallet_address));
  const totalCount = unique.size;
  const spanSeconds = Math.max(
    0,
    Math.floor((newReceiptAtMs - rows[0].received_at) / 1000)
  );

  // "newCount" = wallets first seen in the last 30 minutes. Cheap heuristic
  // to avoid alerting on the same backlog over and over.
  const recentCutoff = Date.now() - 30 * 60 * 1000;
  const recentUnique = new Set(
    rows.filter((r) => r.received_at >= recentCutoff).map((r) => r.wallet_address)
  );
  return { totalCount, spanSeconds, newCount: recentUnique.size };
}

// ---------------------------------------------------------------------------
// MC threshold poller + expiry sweep
// ---------------------------------------------------------------------------

async function pollOnce(): Promise<void> {
  if (!_config) return;
  expireFinished();
  const rows = getAllWatched();
  if (rows.length === 0) return;

  for (const w of rows) {
    try {
      const info = await getTokenInfo(w.token_address);
      const mc = info.marketCapUsd;
      if (mc === null || !Number.isFinite(mc)) continue;
      const initial = w.initial_market_cap ?? mc;
      if (w.initial_market_cap === null) {
        getDb()
          .prepare(
            `UPDATE watched_tokens SET initial_market_cap = ?, highest_mc_seen = ?
             WHERE token_address = ?`
          )
          .run(mc, mc, w.token_address);
      }
      const newHigh = Math.max(w.highest_mc_seen ?? 0, mc);
      if (newHigh > (w.highest_mc_seen ?? 0)) {
        getDb()
          .prepare(`UPDATE watched_tokens SET highest_mc_seen = ? WHERE token_address = ?`)
          .run(newHigh, w.token_address);
      }
      await maybeFireThresholdAlert(w, initial, mc, info.symbol);
    } catch (err) {
      logger.debug('watcher: poll failed for token', {
        token: w.token_address,
        error: (err as Error).message,
      });
    }
  }
}

async function maybeFireThresholdAlert(
  w: WatchedTokenRow,
  initialMc: number,
  currentMc: number,
  symbol: string | null
): Promise<void> {
  if (initialMc <= 0 || !_config) return;
  const multiplier = currentMc / initialMc;
  const hit: number[] = JSON.parse(w.thresholds_hit || '[]') as number[];
  for (const target of _config.mcThresholdMultipliers) {
    if (multiplier >= target && !hit.includes(target)) {
      hit.push(target);
      await _broadcast(
        formatMcThresholdAlert({
          tokenSymbol: symbol ?? w.token_symbol,
          tokenAddress: w.token_address,
          multiplier: target,
          initialMc,
          currentMc,
        })
      );
      logger.info('mc threshold alert', { token: w.token_address, multiplier: target });
    }
  }
  getDb()
    .prepare(`UPDATE watched_tokens SET thresholds_hit = ? WHERE token_address = ?`)
    .run(JSON.stringify(hit), w.token_address);
}

function expireFinished(): void {
  const r = getDb()
    .prepare(`DELETE FROM watched_tokens WHERE expires_at <= ?`)
    .run(Date.now());
  if (r.changes > 0) {
    logger.info('Watched tokens expired', { removed: r.changes });
  }
}
