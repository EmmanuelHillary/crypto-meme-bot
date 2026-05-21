/**
 * tracked_wallets CRUD + lookups.
 *
 * Active vs paused:
 *   - Active wallets are included in the Helius webhook subscription AND
 *     fire alerts. Paused wallets are subscribed but their alerts are
 *     suppressed (so resuming is instantaneous, no re-sync needed).
 *
 * On reflection, including paused wallets in the webhook means a paused
 * wallet still uses Helius webhook capacity. We accept that — Helius's
 * free tier allows up to 100k addresses per webhook, and the
 * pause-resume-without-resync ergonomics are worth it.
 */

import { getDb, type TrackedWalletRow } from '../db';
import { assertValidAddress } from '../utils/solana';

export interface AddWalletInput {
  address: string;
  nickname: string;
  notes?: string;
  category?: 'trader' | 'kol';
}

export function addWallet(input: AddWalletInput): TrackedWalletRow {
  assertValidAddress(input.address, 'wallet address');
  if (!input.nickname || input.nickname.length === 0) {
    throw new Error('nickname is required');
  }
  if (input.nickname.length > 64) {
    throw new Error('nickname must be 64 characters or fewer');
  }
  const category: 'trader' | 'kol' = input.category ?? 'trader';
  const db = getDb();
  const now = Date.now();
  db.prepare(
    `INSERT INTO tracked_wallets (address, nickname, notes, added_at, active, category)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(address) DO UPDATE SET nickname = excluded.nickname,
                                        notes    = excluded.notes,
                                        active   = 1,
                                        category = excluded.category`
  ).run(input.address, input.nickname, input.notes ?? null, now, category);
  return getWallet(input.address)!;
}

/** Convenience for `/addkol` — same as addWallet with category='kol'. */
export function addKolWallet(args: {
  address: string;
  nickname: string;
  twitterHandle?: string;
}): TrackedWalletRow {
  // Twitter handle lives in `notes` per the Phase D spec.
  const notes = args.twitterHandle ? `twitter:${args.twitterHandle}` : undefined;
  return addWallet({
    address: args.address,
    nickname: args.nickname,
    notes,
    category: 'kol',
  });
}

export function removeWallet(address: string): boolean {
  assertValidAddress(address, 'wallet address');
  const r = getDb().prepare(`DELETE FROM tracked_wallets WHERE address = ?`).run(address);
  return r.changes > 0;
}

export function pauseWallet(address: string): boolean {
  assertValidAddress(address, 'wallet address');
  const r = getDb()
    .prepare(`UPDATE tracked_wallets SET active = 0 WHERE address = ?`)
    .run(address);
  return r.changes > 0;
}

export function resumeWallet(address: string): boolean {
  assertValidAddress(address, 'wallet address');
  const r = getDb()
    .prepare(`UPDATE tracked_wallets SET active = 1 WHERE address = ?`)
    .run(address);
  return r.changes > 0;
}

export function getWallet(address: string): TrackedWalletRow | null {
  const row = getDb()
    .prepare<[string], TrackedWalletRow>(`SELECT * FROM tracked_wallets WHERE address = ?`)
    .get(address);
  return row ?? null;
}

export function getAllWallets(): TrackedWalletRow[] {
  return getDb()
    .prepare<[], TrackedWalletRow>(`SELECT * FROM tracked_wallets ORDER BY added_at DESC`)
    .all();
}

export function getActiveAddresses(): string[] {
  return getDb()
    .prepare<[], { address: string }>(
      `SELECT address FROM tracked_wallets WHERE active = 1`
    )
    .all()
    .map((r) => r.address);
}

/**
 * Every address currently in the table (active OR paused). Used by the
 * Helius webhook subscription — see note at top of file.
 */
export function getAllSubscribedAddresses(): string[] {
  return getDb()
    .prepare<[], { address: string }>(`SELECT address FROM tracked_wallets`)
    .all()
    .map((r) => r.address);
}

/** Fast lookup map keyed by address — used inside the alert dispatcher. */
export function getWalletMap(): Map<string, TrackedWalletRow> {
  const map = new Map<string, TrackedWalletRow>();
  for (const w of getAllWallets()) map.set(w.address, w);
  return map;
}

// ---------------------------------------------------------------------------
// Phase D — category helpers
// ---------------------------------------------------------------------------

export function getKolWallets(): TrackedWalletRow[] {
  return getDb()
    .prepare<[], TrackedWalletRow>(
      `SELECT * FROM tracked_wallets WHERE category = 'kol' ORDER BY added_at DESC`
    )
    .all();
}

export function getTraderWallets(): TrackedWalletRow[] {
  return getDb()
    .prepare<[], TrackedWalletRow>(
      `SELECT * FROM tracked_wallets WHERE category = 'trader' ORDER BY added_at DESC`
    )
    .all();
}

/**
 * Update last_active_at on every transaction involving the wallet — used
 * by the KOL freshness filter in the coordination detector.
 */
export function bumpLastActive(addresses: Iterable<string>, atMs: number): void {
  const stmt = getDb().prepare(
    `UPDATE tracked_wallets SET last_active_at = ? WHERE address = ?`
  );
  const trans = getDb().transaction((rows: string[]) => {
    for (const a of rows) stmt.run(atMs, a);
  });
  trans([...addresses]);
}
