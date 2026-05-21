/**
 * KOL coordination detector (Phase D core).
 *
 *   recordReceipt(r)        — INSERT into token_allocations, idempotent on
 *                              (wallet, signature). Returns true if it was
 *                              actually a new row.
 *
 *   checkCoordination(r)    — Look up all token_allocations for r.tokenMint
 *                              in the last windowHours. If unique wallets
 *                              from FRESH KOLs >= minWalletThreshold AND we
 *                              haven't already fired for this token in the
 *                              same window, build a CoordinationSignal and
 *                              persist a coordination_alerts row.
 *
 * Coordination dedup: a single fire per token per windowHours. The
 * signature column is `coord:<token>:<first_receipt_at>` so the same
 * window can never produce two rows even on race.
 *
 * Window semantics: sliding window keyed off the EARLIEST receipt within
 * the last windowHours. If 5 KOLs receive over 3 hours, the alert lists
 * the full 3-hour span. Subsequent receipts inside the same window are
 * recorded as allocations but don't re-fire (escalation alerts on watched
 * tokens are handled separately in watcher.ts).
 */

import { getDb, type TokenAllocationRow, type CoordinationAlertRow } from '../db';
import { logger } from '../utils/logger';
import type { CoordinationConfig } from '../config';
import type { NormalizedReceipt } from '../webhook/parser';

export interface CoordinationSignal {
  alertId: number;
  tokenAddress: string;
  tokenSymbol: string | null;
  walletCount: number;
  walletAddresses: string[];
  firstReceiptAt: number; // unix ms
  lastReceiptAt: number;
  signature: string;
  receipts: TokenAllocationRow[];
}

/**
 * Insert a token_allocations row for this receipt. Returns true if it was
 * new, false if the (wallet, signature) tuple was already there.
 */
export function recordReceipt(args: {
  receipt: NormalizedReceipt;
  tokenSymbol: string | null;
  tokenName: string | null;
}): boolean {
  const { receipt, tokenSymbol, tokenName } = args;
  try {
    const r = getDb()
      .prepare(
        `INSERT INTO token_allocations
          (wallet_address, token_address, token_symbol, token_name,
           amount, signature, received_at, source_address)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        receipt.walletAddress,
        receipt.tokenMint,
        tokenSymbol,
        tokenName,
        receipt.tokenAmount,
        receipt.signature,
        receipt.blockTime * 1000,
        receipt.fromAddress
      );
    return r.changes > 0;
  } catch (err) {
    // UNIQUE(wallet, signature) — webhook redelivery or test-webhook replay.
    if (/UNIQUE/i.test((err as Error).message)) return false;
    throw err;
  }
}

/**
 * Look back over the last windowHours of allocations for this token and
 * decide whether a coordination alert should fire. Returns the signal
 * (and persists it) or null.
 */
export function checkCoordination(args: {
  tokenAddress: string;
  config: CoordinationConfig;
}): CoordinationSignal | null {
  const { tokenAddress, config } = args;
  const db = getDb();
  const now = Date.now();
  const windowMs = config.windowHours * 60 * 60 * 1000;
  const windowStart = now - windowMs;
  const freshnessCutoff = now - config.kolFreshnessRequiredDays * 24 * 60 * 60 * 1000;

  // 1. Dedup — already alerted for this token in the current window?
  const existing = db
    .prepare<[string, number], { id: number; muted_until: number | null }>(
      `SELECT id, muted_until FROM coordination_alerts
       WHERE token_address = ? AND fired_at >= ?
       ORDER BY fired_at DESC LIMIT 1`
    )
    .get(tokenAddress, windowStart);
  if (existing) {
    logger.debug('coordination: suppressed (already fired in window)', {
      tokenAddress,
      lastAlertId: existing.id,
    });
    return null;
  }

  // 2. Global mute? (any non-expired mute row counts)
  const muted = db
    .prepare<[number], { muted_until: number | null }>(
      `SELECT muted_until FROM coordination_alerts
       WHERE muted_until IS NOT NULL AND muted_until > ?
       LIMIT 1`
    )
    .get(now);
  if (muted) {
    logger.debug('coordination: globally muted', { tokenAddress });
    return null;
  }

  // 3. Pull all in-window allocations for this token, joined to wallet
  //    rows so we can apply freshness + ensure they're KOL category.
  const rows = db
    .prepare<
      [string, number],
      TokenAllocationRow & {
        wallet_category: string;
        wallet_active: number;
        wallet_last_active: number | null;
      }
    >(
      `SELECT a.*,
              w.category    AS wallet_category,
              w.active      AS wallet_active,
              w.last_active_at AS wallet_last_active
       FROM token_allocations a
       JOIN tracked_wallets w ON w.address = a.wallet_address
       WHERE a.token_address = ?
         AND a.received_at  >= ?
       ORDER BY a.received_at ASC`
    )
    .all(tokenAddress, windowStart);

  // 4. Apply filters: must be KOL category, active, AND fresh.
  const eligible = rows.filter((r) => {
    if (r.wallet_category !== 'kol') return false;
    if (r.wallet_active !== 1) return false;
    if (r.wallet_last_active === null) return true; // never observed — give benefit of doubt
    return r.wallet_last_active >= freshnessCutoff;
  });

  // Unique wallets only — same wallet receiving twice doesn't double-count.
  const uniqueAddresses = Array.from(new Set(eligible.map((r) => r.wallet_address)));
  if (uniqueAddresses.length < config.minWalletThreshold) {
    logger.debug('coordination: under threshold', {
      tokenAddress,
      unique: uniqueAddresses.length,
      threshold: config.minWalletThreshold,
    });
    return null;
  }

  const firstReceiptAt = eligible[0].received_at;
  const lastReceiptAt = eligible[eligible.length - 1].received_at;
  const signature = `coord:${tokenAddress}:${firstReceiptAt}`;
  const tokenSymbol = eligible.find((r) => r.token_symbol)?.token_symbol ?? null;

  // 5. Persist. UNIQUE(signature) is our final race guard.
  let insertedId: number;
  try {
    const res = db
      .prepare(
        `INSERT INTO coordination_alerts
          (token_address, token_symbol, wallet_count, wallets_involved,
           first_receipt_at, last_receipt_at, signature, fired_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        tokenAddress,
        tokenSymbol,
        uniqueAddresses.length,
        JSON.stringify(uniqueAddresses),
        firstReceiptAt,
        lastReceiptAt,
        signature,
        now
      );
    insertedId = Number(res.lastInsertRowid);
  } catch (err) {
    if (/UNIQUE/i.test((err as Error).message)) {
      logger.debug('coordination: race — another caller persisted first', { signature });
      return null;
    }
    throw err;
  }

  // 6. Mark the contributing allocation rows so we don't reuse them
  //    for "escalation" math against a future re-fire.
  const ids = eligible.map((r) => r.id);
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(
      `UPDATE token_allocations SET coordination_alert_fired = 1
       WHERE id IN (${placeholders})`
    ).run(...ids);
  }

  return {
    alertId: insertedId,
    tokenAddress,
    tokenSymbol,
    walletCount: uniqueAddresses.length,
    walletAddresses: uniqueAddresses,
    firstReceiptAt,
    lastReceiptAt,
    signature,
    receipts: eligible,
  };
}

// ---------------------------------------------------------------------------
// History / queries
// ---------------------------------------------------------------------------

export function getCoordinationHistory(days: number): CoordinationAlertRow[] {
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  return getDb()
    .prepare<[number], CoordinationAlertRow>(
      `SELECT * FROM coordination_alerts WHERE fired_at >= ? ORDER BY fired_at DESC`
    )
    .all(since);
}

export function getCoordinationById(id: number): CoordinationAlertRow | null {
  return (
    getDb()
      .prepare<[number], CoordinationAlertRow>(
        `SELECT * FROM coordination_alerts WHERE id = ?`
      )
      .get(id) ?? null
  );
}

/**
 * Mute future coordination alerts for `hours` hours. We do this by writing
 * a row with `muted_until = now + hours*3600*1000` and no other meaningful
 * fields — `checkCoordination` reads any non-expired mute and suppresses.
 */
export function muteCoordinationAlerts(hours: number): number {
  const until = Date.now() + hours * 60 * 60 * 1000;
  const r = getDb()
    .prepare(
      `INSERT INTO coordination_alerts
        (token_address, token_symbol, wallet_count, wallets_involved,
         first_receipt_at, last_receipt_at, signature, fired_at, muted_until)
       VALUES ('GLOBAL_MUTE', NULL, 0, '[]', ?, ?, ?, ?, ?)`
    )
    .run(Date.now(), Date.now(), `mute:${Date.now()}`, Date.now(), until);
  return Number(r.lastInsertRowid);
}
