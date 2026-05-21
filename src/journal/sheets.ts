/**
 * Google Sheets journaling.
 *
 * Two writes per alert:
 *   1. appendAlertRow() — append a row with the 18 auto-fillable columns.
 *      Returns the row number (1-indexed) so we can edit it later.
 *   2. updateNote(row, text) — sets column 25 (Notes) on an existing row.
 *
 * Columns 19–26 (My Entry Price ... Outcome) are left blank for the user
 * to fill in manually after the actual trade.
 *
 * Auth: service account JSON, loaded lazily so test-sheets.js can keep
 * running without booting the whole bot.
 */

import fs from 'fs';
import path from 'path';
import { google, type sheets_v4 } from 'googleapis';
import type { AppConfig } from '../config';
import { logger } from '../utils/logger';

const COLUMNS = [
  'Timestamp',
  'Wallet Address',
  'Wallet Nickname',
  'Action',
  'Token Name',
  'Token Symbol',
  'Token Address',
  'Wallet SOL Amount',
  'Wallet USD Value',
  'Token Price',
  'Market Cap',
  'Liquidity',
  'Wallet Realized PnL USD',
  'Wallet Hold Time',
  'Transaction Signature',
  'DexScreener Link',
  'Rugcheck Link',
  'GMGN Link',
  'My Entry Price',
  'My Buy Amount SOL',
  'My Exit Price',
  'My Exit Time',
  'My PnL SOL',
  'My PnL %',
  'Notes',
  'Outcome',
];
const NOTES_COLUMN_INDEX = 25; // 1-based: column Y

const COORD_TAB_DEFAULT = 'Coordination';
const COORD_COLUMNS = [
  'Timestamp',
  'Token Symbol',
  'Token Name',
  'Token Address',
  'Market Cap',
  'Liquidity',
  'Wallet Count',
  'Wallets',
  'Window Start',
  'Window End',
  'DexScreener Link',
  'Rugcheck Link',
  'Bubblemaps Link',
  'Outcome',
  'My Action',
  'Notes',
];

let _client: sheets_v4.Sheets | null = null;
let _spreadsheetId: string | null = null;
let _tab: string | null = null;
let _coordTab: string = COORD_TAB_DEFAULT;

export function initSheets(config: AppConfig): void {
  _spreadsheetId = config.google.sheetsId;
  _tab = config.google.sheetsTab;
}

function getClient(): sheets_v4.Sheets {
  if (_client) return _client;
  if (!_spreadsheetId || !_tab) {
    throw new Error('initSheets(config) must be called before any Sheets call');
  }
  const credentials = loadServiceAccountCredentials();
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  _client = google.sheets({ version: 'v4', auth });
  return _client;
}

/**
 * Load Google service-account credentials.
 *
 *  Priority 1 — GOOGLE_SERVICE_ACCOUNT_B64 (production / Railway / Fly /
 *               anywhere files don't persist). Base64-encoded JSON.
 *  Priority 2 — GOOGLE_SERVICE_ACCOUNT_PATH file on disk (local dev).
 *               Defaults to ./service-account.json.
 *
 * Throws a helpful error if neither is available.
 */
function loadServiceAccountCredentials(): Record<string, unknown> {
  const b64 = process.env.GOOGLE_SERVICE_ACCOUNT_B64;
  if (b64 && b64.length > 0) {
    let decoded: string;
    try {
      decoded = Buffer.from(b64, 'base64').toString('utf8');
    } catch (err) {
      throw new Error(
        `Failed to base64-decode GOOGLE_SERVICE_ACCOUNT_B64: ${(err as Error).message}`
      );
    }
    try {
      return JSON.parse(decoded) as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `GOOGLE_SERVICE_ACCOUNT_B64 decoded to invalid JSON: ${(err as Error).message}`
      );
    }
  }

  const filePath = process.env.GOOGLE_SERVICE_ACCOUNT_PATH ?? './service-account.json';
  const absolutePath = path.resolve(filePath);
  if (fs.existsSync(absolutePath)) {
    return JSON.parse(fs.readFileSync(absolutePath, 'utf8')) as Record<string, unknown>;
  }

  throw new Error(
    'Google service account not found. Set GOOGLE_SERVICE_ACCOUNT_B64 env var ' +
      'or provide a service-account.json file (path configurable via ' +
      'GOOGLE_SERVICE_ACCOUNT_PATH).'
  );
}

// ---------------------------------------------------------------------------
// Alert row
// ---------------------------------------------------------------------------

export interface AlertRowData {
  timestampIso: string;
  walletAddress: string;
  walletNickname: string;
  action: 'BUY' | 'SELL';
  tokenName: string | null;
  tokenSymbol: string | null;
  tokenAddress: string;
  walletSolAmount: number;
  walletUsdValue: number | null;
  tokenPrice: number | null;
  marketCap: number | null;
  liquidity: number | null;
  walletRealizedPnlUsd: number | null;
  walletHoldTime: string | null; // human "3h 24m"
  signature: string;
  dexscreenerLink: string;
  rugcheckLink: string;
  gmgnLink: string;
}

/**
 * Append a row. Returns the row number (1-based) of the appended row,
 * or null if the row number couldn't be parsed (still appended).
 */
export async function appendAlertRow(row: AlertRowData): Promise<number | null> {
  const client = getClient();
  const values = [
    row.timestampIso,
    row.walletAddress,
    row.walletNickname,
    row.action,
    row.tokenName ?? '',
    row.tokenSymbol ?? '',
    row.tokenAddress,
    row.walletSolAmount,
    row.walletUsdValue ?? '',
    row.tokenPrice ?? '',
    row.marketCap ?? '',
    row.liquidity ?? '',
    row.walletRealizedPnlUsd ?? '',
    row.walletHoldTime ?? '',
    row.signature,
    row.dexscreenerLink,
    row.rugcheckLink,
    row.gmgnLink,
    // Manual columns blank
    '', '', '', '', '', '', '', '',
  ];
  const res = await client.spreadsheets.values.append({
    spreadsheetId: _spreadsheetId!,
    range: `${_tab}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [values] },
  });
  return parseAppendedRow(res.data.updates?.updatedRange ?? '');
}

/**
 * Edits column Y (Notes) on the given row. Appends `text` to whatever is
 * already there (separated by a newline).
 */
export async function updateNote(rowNumber: number, text: string): Promise<void> {
  if (rowNumber < 2) throw new Error('rowNumber must be ≥ 2 (1 is the header)');
  const client = getClient();
  const colLetter = columnIndexToLetter(NOTES_COLUMN_INDEX);
  const range = `${_tab}!${colLetter}${rowNumber}`;

  // Read existing, append new line, write back.
  const existing = await client.spreadsheets.values.get({
    spreadsheetId: _spreadsheetId!,
    range,
  });
  const prev = (existing.data.values?.[0]?.[0] as string | undefined) ?? '';
  const next = prev.length === 0 ? text : `${prev}\n${text}`;

  await client.spreadsheets.values.update({
    spreadsheetId: _spreadsheetId!,
    range,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[next]] },
  });
}

/**
 * One-time setup helper: writes the column headers to row 1 if the sheet is
 * blank. Called by /sheetstest and by the boot path if the configured tab
 * has no row 1.
 */
export async function ensureHeaders(): Promise<boolean> {
  const client = getClient();
  const head = await client.spreadsheets.values.get({
    spreadsheetId: _spreadsheetId!,
    range: `${_tab}!A1:Z1`,
  });
  if (head.data.values && head.data.values[0] && head.data.values[0].length > 0) {
    return false; // already has headers
  }
  await client.spreadsheets.values.update({
    spreadsheetId: _spreadsheetId!,
    range: `${_tab}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [COLUMNS] },
  });
  logger.info('Wrote Sheets header row', { tab: _tab });
  return true;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract the row number from a range like "Trades!A47:Z47". */
function parseAppendedRow(updatedRange: string): number | null {
  const match = /![A-Z]+(\d+):/.exec(updatedRange);
  return match ? parseInt(match[1], 10) : null;
}

function columnIndexToLetter(n: number): string {
  // 1 → A, 26 → Z, 27 → AA, etc.
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export const SHEETS_COLUMNS = COLUMNS;

// ---------------------------------------------------------------------------
// Phase D — Coordination tab
// ---------------------------------------------------------------------------

export interface CoordinationRowData {
  timestampIso: string;
  tokenSymbol: string | null;
  tokenName: string | null;
  tokenAddress: string;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  walletCount: number;
  wallets: string;
  windowStartIso: string;
  windowEndIso: string;
  dexscreenerLink: string;
  rugcheckLink: string;
  bubblemapsLink: string;
}

export async function appendCoordinationRow(row: CoordinationRowData): Promise<number | null> {
  const client = getClient();
  await ensureCoordinationTabAndHeaders(client);
  const values = [
    row.timestampIso,
    row.tokenSymbol ?? '',
    row.tokenName ?? '',
    row.tokenAddress,
    row.marketCapUsd ?? '',
    row.liquidityUsd ?? '',
    row.walletCount,
    row.wallets,
    row.windowStartIso,
    row.windowEndIso,
    row.dexscreenerLink,
    row.rugcheckLink,
    row.bubblemapsLink,
    '', '', '', // Outcome, My Action, Notes — manual columns
  ];
  const res = await client.spreadsheets.values.append({
    spreadsheetId: _spreadsheetId!,
    range: `${_coordTab}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [values] },
  });
  return parseAppendedRow(res.data.updates?.updatedRange ?? '');
}

async function ensureCoordinationTabAndHeaders(client: sheets_v4.Sheets): Promise<void> {
  // Look up the workbook's existing tabs; create Coordination if missing.
  const meta = await client.spreadsheets.get({ spreadsheetId: _spreadsheetId! });
  const exists = (meta.data.sheets ?? []).some(
    (s) => s.properties && s.properties.title === _coordTab
  );
  if (!exists) {
    await client.spreadsheets.batchUpdate({
      spreadsheetId: _spreadsheetId!,
      requestBody: {
        requests: [{ addSheet: { properties: { title: _coordTab } } }],
      },
    });
    logger.info('Created Sheets tab', { tab: _coordTab });
  }
  // Headers: if row 1 is blank, write them.
  const head = await client.spreadsheets.values.get({
    spreadsheetId: _spreadsheetId!,
    range: `${_coordTab}!A1:P1`,
  });
  if (!head.data.values || head.data.values.length === 0 || head.data.values[0].length === 0) {
    await client.spreadsheets.values.update({
      spreadsheetId: _spreadsheetId!,
      range: `${_coordTab}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [COORD_COLUMNS] },
    });
    logger.info('Wrote Coordination headers', { tab: _coordTab });
  }
}

export const COORDINATION_COLUMNS = COORD_COLUMNS;
