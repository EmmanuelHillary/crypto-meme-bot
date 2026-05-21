/**
 * SQLite layer using better-sqlite3 (synchronous, fast, single-process safe).
 *
 * better-sqlite3 vs node-sqlite3:
 *   - synchronous API => no callback hell, easier reasoning
 *   - faster for single-process workloads (this app is single-process)
 *   - WAL mode is enabled below for better concurrent reader behavior
 *
 * The connection is opened once and reused. Migrations run idempotently
 * via `CREATE TABLE IF NOT EXISTS` plus a small bot_state version key.
 */

import Database from 'better-sqlite3';
import type { Database as DB } from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

let _db: DB | null = null;

const SCHEMA_VERSION = 3;

const MIGRATIONS: string[] = [
  // v1: initial schema
  `
  CREATE TABLE IF NOT EXISTS tracked_wallets (
    address     TEXT PRIMARY KEY,
    nickname    TEXT NOT NULL,
    notes       TEXT,
    added_at    INTEGER NOT NULL,
    active      INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS vetting_results (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    wallet_address      TEXT NOT NULL,
    run_at              INTEGER NOT NULL,
    verdict             TEXT NOT NULL,
    criteria_met        INTEGER NOT NULL,
    criteria_total      INTEGER NOT NULL,
    realized_pnl_usd    REAL,
    win_rate            REAL,
    total_trades        INTEGER,
    unique_tokens       INTEGER,
    avg_hold_minutes    REAL,
    funding_source      TEXT,
    sniper_buy_pct      REAL,
    raw_report_json     TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_vetting_results_wallet
    ON vetting_results(wallet_address, run_at DESC);

  CREATE TABLE IF NOT EXISTS tx_cache (
    signature       TEXT PRIMARY KEY,
    wallet_address  TEXT NOT NULL,
    slot            INTEGER NOT NULL,
    block_time      INTEGER NOT NULL,
    parsed_json     TEXT NOT NULL,
    fetched_at      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tx_cache_wallet_time
    ON tx_cache(wallet_address, block_time DESC);

  CREATE TABLE IF NOT EXISTS alerts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    signature       TEXT UNIQUE NOT NULL,
    wallet_address  TEXT NOT NULL,
    action          TEXT NOT NULL,
    token_address   TEXT NOT NULL,
    token_symbol    TEXT,
    sol_amount      REAL,
    usd_value       REAL,
    fired_at        INTEGER NOT NULL,
    sheets_logged   INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_alerts_fired_at
    ON alerts(fired_at DESC);
  CREATE INDEX IF NOT EXISTS idx_alerts_wallet
    ON alerts(wallet_address, fired_at DESC);

  CREATE TABLE IF NOT EXISTS bot_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Cache table for historical SOL prices keyed by minute timestamp.
  -- Used by the vetting PnL calculator.
  CREATE TABLE IF NOT EXISTS price_cache (
    minute_ts   INTEGER PRIMARY KEY,
    sol_usd     REAL NOT NULL,
    fetched_at  INTEGER NOT NULL
  );

  -- Cache for token mint creation slots (for sniper detection).
  CREATE TABLE IF NOT EXISTS mint_creation_cache (
    mint           TEXT PRIMARY KEY,
    creation_slot  INTEGER NOT NULL,
    fetched_at     INTEGER NOT NULL
  );
  `,

  // v2: Phase C — alerts gets two new columns and an extra index.
  //
  //   sheets_row    -> row number returned by Sheets API append; lets the
  //                    "Add note" callback edit the right row later.
  //   token_amount  -> human-units of the token leg of the swap; needed to
  //                    prorate realized PnL on partial sells.
  //
  // SQLite ALTER TABLE supports adding nullable columns without default.
  `
  ALTER TABLE alerts ADD COLUMN sheets_row INTEGER;
  ALTER TABLE alerts ADD COLUMN token_amount REAL;
  CREATE INDEX IF NOT EXISTS idx_alerts_wallet_token
    ON alerts(wallet_address, token_address, fired_at);
  `,

  // v3: Phase D — KOL coordination detection.
  //
  //   tracked_wallets.category       'trader' | 'kol' — drives dispatch behaviour
  //   tracked_wallets.last_active_at  unix ms — used to enforce KOL freshness
  //
  // New tables:
  //   token_allocations    every "didn't-buy" SPL receipt by a KOL wallet
  //   coordination_alerts  fired when N+ KOLs receive the same token in window
  //   watched_tokens       follow-on tracking after user taps "Watch Token"
  `
  ALTER TABLE tracked_wallets ADD COLUMN category TEXT NOT NULL DEFAULT 'trader';
  ALTER TABLE tracked_wallets ADD COLUMN last_active_at INTEGER;

  CREATE TABLE IF NOT EXISTS token_allocations (
    id                       INTEGER PRIMARY KEY AUTOINCREMENT,
    wallet_address           TEXT NOT NULL,
    token_address            TEXT NOT NULL,
    token_symbol             TEXT,
    token_name               TEXT,
    amount                   REAL NOT NULL,
    signature                TEXT NOT NULL,
    received_at              INTEGER NOT NULL,
    source_address           TEXT,
    coordination_alert_fired INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_allocations_token_time
    ON token_allocations(token_address, received_at);
  CREATE INDEX IF NOT EXISTS idx_allocations_wallet
    ON token_allocations(wallet_address, received_at DESC);
  -- Same (wallet, signature) tuple should never be recorded twice — dedup
  -- against webhook redelivery and replays from test-webhook.js.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_allocations_wallet_sig
    ON token_allocations(wallet_address, signature);

  CREATE TABLE IF NOT EXISTS coordination_alerts (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    token_address     TEXT NOT NULL,
    token_symbol      TEXT,
    wallet_count      INTEGER NOT NULL,
    wallets_involved  TEXT NOT NULL,        -- JSON array of addresses
    first_receipt_at  INTEGER NOT NULL,
    last_receipt_at   INTEGER NOT NULL,
    signature         TEXT UNIQUE NOT NULL, -- 'coord:<token>:<window_start>'
    fired_at          INTEGER NOT NULL,
    sheets_logged     INTEGER NOT NULL DEFAULT 0,
    sheets_row        INTEGER,
    muted_until       INTEGER               -- epoch ms; null = not muted
  );
  CREATE INDEX IF NOT EXISTS idx_coord_token_time
    ON coordination_alerts(token_address, fired_at DESC);

  CREATE TABLE IF NOT EXISTS watched_tokens (
    token_address          TEXT PRIMARY KEY,
    token_symbol           TEXT,
    watched_since          INTEGER NOT NULL,
    coordination_alert_id  INTEGER,
    expires_at             INTEGER NOT NULL,
    initial_market_cap     REAL,
    highest_mc_seen        REAL,
    thresholds_hit         TEXT NOT NULL DEFAULT '[]'  -- JSON array of multipliers already alerted
  );
  CREATE INDEX IF NOT EXISTS idx_watched_expires ON watched_tokens(expires_at);
  `,
];

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export function initDb(dbPath: string): DB {
  if (_db) return _db;

  // Ensure the parent dir exists. The config loader does this too,
  // but defending here keeps tests / CLI scripts safe.
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const db = new Database(dbPath);
  // WAL gives us better concurrent read performance and crash safety.
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');

  runMigrations(db);

  _db = db;
  return db;
}

export function getDb(): DB {
  if (!_db) {
    throw new Error('Database not initialized. Call initDb(path) first.');
  }
  return _db;
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

function runMigrations(db: DB): void {
  // Make sure bot_state exists so we can read the version key.
  db.exec(`CREATE TABLE IF NOT EXISTS bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const row = db
    .prepare<[], { value: string }>(`SELECT value FROM bot_state WHERE key = 'schema_version'`)
    .get();
  const currentVersion = row ? Number(row.value) : 0;

  if (currentVersion >= SCHEMA_VERSION) return;

  const tx = db.transaction(() => {
    for (let v = currentVersion; v < SCHEMA_VERSION; v++) {
      db.exec(MIGRATIONS[v]);
    }
    db.prepare(
      `INSERT INTO bot_state (key, value) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(String(SCHEMA_VERSION));
  });
  tx();
}

// ---------------------------------------------------------------------------
// Typed row interfaces
// ---------------------------------------------------------------------------

export interface TrackedWalletRow {
  address: string;
  nickname: string;
  notes: string | null;
  added_at: number;
  active: number;
  category: 'trader' | 'kol';
  last_active_at: number | null;
}

export interface TokenAllocationRow {
  id: number;
  wallet_address: string;
  token_address: string;
  token_symbol: string | null;
  token_name: string | null;
  amount: number;
  signature: string;
  received_at: number;
  source_address: string | null;
  coordination_alert_fired: number;
}

export interface CoordinationAlertRow {
  id: number;
  token_address: string;
  token_symbol: string | null;
  wallet_count: number;
  wallets_involved: string; // JSON
  first_receipt_at: number;
  last_receipt_at: number;
  signature: string;
  fired_at: number;
  sheets_logged: number;
  sheets_row: number | null;
  muted_until: number | null;
}

export interface WatchedTokenRow {
  token_address: string;
  token_symbol: string | null;
  watched_since: number;
  coordination_alert_id: number | null;
  expires_at: number;
  initial_market_cap: number | null;
  highest_mc_seen: number | null;
  thresholds_hit: string; // JSON array
}

export interface AlertRow {
  id: number;
  signature: string;
  wallet_address: string;
  action: 'BUY' | 'SELL';
  token_address: string;
  token_symbol: string | null;
  sol_amount: number | null;
  usd_value: number | null;
  fired_at: number;
  sheets_logged: number;
  sheets_row: number | null;
  token_amount: number | null;
}

export interface VettingResultRow {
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

// ---------------------------------------------------------------------------
// bot_state helpers
// ---------------------------------------------------------------------------

export function setState(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO bot_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(key, value);
}

export function getState(key: string): string | null {
  const row = getDb()
    .prepare<[string], { value: string }>(`SELECT value FROM bot_state WHERE key = ?`)
    .get(key);
  return row ? row.value : null;
}

// ---------------------------------------------------------------------------
// Stat helpers used by /status (Phase A)
// ---------------------------------------------------------------------------

export interface StatusCounts {
  trackedWallets: number;
  alertsToday: number;
  alertsThisWeek: number;
  lastAlertAt: number | null;
  paused: boolean;
}

export function getStatusCounts(): StatusCounts {
  const db = getDb();
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;

  const tracked = db
    .prepare<[], { c: number }>(`SELECT COUNT(*) AS c FROM tracked_wallets WHERE active = 1`)
    .get();
  const today = db
    .prepare<[number], { c: number }>(`SELECT COUNT(*) AS c FROM alerts WHERE fired_at >= ?`)
    .get(dayAgo);
  const week = db
    .prepare<[number], { c: number }>(`SELECT COUNT(*) AS c FROM alerts WHERE fired_at >= ?`)
    .get(weekAgo);
  const last = db
    .prepare<[], { fired_at: number | null }>(`SELECT MAX(fired_at) AS fired_at FROM alerts`)
    .get();

  return {
    trackedWallets: tracked?.c ?? 0,
    alertsToday: today?.c ?? 0,
    alertsThisWeek: week?.c ?? 0,
    lastAlertAt: last?.fired_at ?? null,
    paused: getState('alerts_paused') === '1',
  };
}
