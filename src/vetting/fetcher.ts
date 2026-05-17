/**
 * Pulls a wallet's enhanced transaction history back N days, with disk cache.
 *
 * Algorithm:
 *   1. Compute cutoffSec = now - lookbackDays
 *   2. Pre-load cached rows in window, filtering out dust on the way out
 *      (defense against legacy cache entries from before the dust filter).
 *   3. Page Helius newest-first via getEnhancedTransactions, using
 *      `before=<lastSig>`. For each page:
 *         - drop dust + irrelevant txs (failed, COMPRESSED_NFT_MINT, address-poisoning)
 *         - cache + emit only what survives the filter
 *   4. Continue paging until the page's oldest tx is older than cutoffSec
 *      OR the safety cap on raw signatures is reached. We do NOT cap by
 *      page count or by surviving tx count — heavily-dusted wallets need
 *      to walk through hundreds of dust pages to find their real swaps.
 *
 * Force-refresh: when forceRefresh=true, the wallet's cached rows are
 * deleted before fetching — used by the "Re-vet" inline button.
 */

import { getDb } from '../db';
import { getHelius, type HeliusEnhancedTx } from '../utils/helius';
import { logger } from '../utils/logger';
import { isDustOrIrrelevant } from '../utils/swapDetector';

export interface FetchOptions {
  lookbackDays: number;
  forceRefresh?: boolean;
  /**
   * Hard safety cap on RAW signatures fetched (not surviving txs).
   * Default 50_000 (~500 pages) — high enough to absorb heavy dust spam,
   * low enough to prevent runaway requests on a malformed wallet.
   */
  maxRawSignatures?: number;
  /** Called every page so the caller (Telegram) can show progress. */
  onProgress?: (info: { fetched: number; rawScanned: number; oldestSec: number | null }) => void;
}

export interface FetchResult {
  transactions: HeliusEnhancedTx[];
  fromCache: number;
  fetched: number;
  rawScanned: number;
  dustFiltered: number;
}

interface CachedRow {
  signature: string;
  parsed_json: string;
  block_time: number;
}

export async function fetchWalletTransactions(
  wallet: string,
  opts: FetchOptions
): Promise<FetchResult> {
  const db = getDb();
  const helius = getHelius();
  const cutoffSec = Math.floor(Date.now() / 1000) - opts.lookbackDays * 86400;
  const maxRaw = opts.maxRawSignatures ?? 50_000;

  if (opts.forceRefresh) {
    const del = db.prepare(`DELETE FROM tx_cache WHERE wallet_address = ?`).run(wallet);
    logger.info('tx_cache cleared for force refresh', { wallet, removed: del.changes });
  }

  // ------------------------------------------------------------------
  // Phase 1: load cached rows in window, applying current dust filter.
  // ------------------------------------------------------------------
  const cachedRows = db
    .prepare<[string, number], CachedRow>(
      `SELECT signature, parsed_json, block_time FROM tx_cache
       WHERE wallet_address = ? AND block_time >= ?
       ORDER BY block_time DESC`
    )
    .all(wallet, cutoffSec);

  const out: HeliusEnhancedTx[] = [];
  const cachedSigs = new Set<string>();
  let cachedDustDropped = 0;
  for (const r of cachedRows) {
    let parsed: HeliusEnhancedTx;
    try {
      parsed = JSON.parse(r.parsed_json) as HeliusEnhancedTx;
    } catch {
      continue; // corrupt row; skip
    }
    cachedSigs.add(r.signature);
    if (isDustOrIrrelevant(parsed, wallet)) {
      cachedDustDropped += 1;
      continue;
    }
    out.push(parsed);
  }
  if (cachedDustDropped > 0) {
    logger.debug('Filtered legacy dust from cache', { wallet, dropped: cachedDustDropped });
  }

  // ------------------------------------------------------------------
  // Phase 2: page Helius newest→oldest until cutoff.
  // ------------------------------------------------------------------
  let before: string | undefined = undefined;
  let pages = 0;
  let fetched = 0;
  let rawScanned = 0;
  let dustFiltered = 0;

  while (rawScanned < maxRaw) {
    const page = await helius.getEnhancedTransactions(wallet, { before, limit: 100 });
    pages += 1;
    if (page.length === 0) break;
    rawScanned += page.length;

    let crossedCutoff = false;
    const newRows: HeliusEnhancedTx[] = [];

    for (const tx of page) {
      const ts = tx.timestamp;
      if (typeof ts === 'number' && ts < cutoffSec) {
        crossedCutoff = true;
        continue;
      }
      if (cachedSigs.has(tx.signature)) continue;

      // Filter dust BEFORE caching — saves disk + downstream work.
      if (isDustOrIrrelevant(tx, wallet)) {
        dustFiltered += 1;
        cachedSigs.add(tx.signature); // remember so we don't re-evaluate next page
        continue;
      }

      newRows.push(tx);
      out.push(tx);
      cachedSigs.add(tx.signature);
      fetched += 1;
    }

    if (newRows.length > 0) {
      const insert = db.prepare(
        `INSERT OR IGNORE INTO tx_cache
         (signature, wallet_address, slot, block_time, parsed_json, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      const now = Date.now();
      const trans = db.transaction((rows: HeliusEnhancedTx[]) => {
        for (const r of rows) {
          insert.run(r.signature, wallet, r.slot, r.timestamp, JSON.stringify(r), now);
        }
      });
      trans(newRows);
    }

    opts.onProgress?.({
      fetched: out.length,
      rawScanned,
      oldestSec: page[page.length - 1]?.timestamp ?? null,
    });

    if (crossedCutoff) break;
    if (page.length < 100) break; // last page from Helius

    before = page[page.length - 1].signature;
  }

  // Dedupe (cache + fresh might overlap on edge tx) and re-sort newest-first.
  const dedup = new Map<string, HeliusEnhancedTx>();
  for (const tx of out) dedup.set(tx.signature, tx);
  const sorted = [...dedup.values()].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));

  logger.info('Wallet history fetched', {
    wallet,
    pages,
    rawScanned,
    surviving: sorted.length,
    freshlyFetched: fetched,
    fromCache: sorted.length - fetched,
    dustFiltered,
  });

  return {
    transactions: sorted,
    fromCache: sorted.length - fetched,
    fetched,
    rawScanned,
    dustFiltered,
  };
}
