/* eslint-disable no-console */
/**
 * test-mc-threshold.ts — smoke-test the watched-token market-cap threshold
 * alerts (the "🚀 2x / 5x / 10x" pings) without waiting for a real token to
 * actually moon.
 *
 * HOW IT WORKS
 *   The watcher poller fires a threshold alert when
 *       currentMarketCap / initial_market_cap >= target
 *   for each target in coordination-config.json `mcThresholdMultipliers`
 *   (default [2, 5, 10]), deduped via the row's `thresholds_hit` JSON.
 *
 *   So to force the alerts deterministically we don't fake the *current* MC
 *   (that comes from a live Birdeye/Jupiter lookup) — instead we seed a
 *   watched_tokens row whose `initial_market_cap` is set to
 *       liveMc / desiredMultiplier
 *   Then a single poll sees a multiplier ~= desiredMultiplier and trips every
 *   threshold at or below it. With the default desiredMultiplier of 12 you get
 *   all three pings (2x, 5x, 10x) in one shot, which also exercises the dedup.
 *
 * USAGE
 *   npm run test:mc                         # WIF, desiredMultiplier 12, fire now
 *   npm run test:mc -- <mint>               # different token
 *   npm run test:mc -- <mint> <multiplier>  # e.g. 6 -> trips 2x and 5x only
 *   npm run test:mc -- <mint> <mult> --seed-only   # don't fire; let the live bot poll
 *   npm run test:mc -- <mint> <mult> --keep        # leave the watched row in place
 *
 * MODES
 *   default (immediate)  Boots a send-only Telegram client (polling:false, so
 *                        it will NOT 409 against a running bot) and runs ONE
 *                        poll right now. You should see the pings in Telegram
 *                        within a second or two.
 *
 *   --seed-only          Just seeds the watched_tokens row and exits. Use this
 *                        while `npm run dev` is running — the bot's own poller
 *                        will fire within `mcPollIntervalMinutes` (default 5).
 *                        Tip: temporarily set mcPollIntervalMinutes to 1 in
 *                        config/coordination-config.json for a faster loop.
 *
 * NOTE
 *   Pick a token that actually has market-cap data (a liquid one). The default
 *   WIF works. If Birdeye/Jupiter return no MC for the mint, the script tells
 *   you and exits — there's nothing to multiply against.
 */

import TelegramBot from 'node-telegram-bot-api';

import { loadConfig } from '../src/config';
import { configureLogger } from '../src/utils/logger';
import { initDb, closeDb } from '../src/db';
import { initHelius } from '../src/utils/helius';
import { initPriceModule } from '../src/metadata/price';
import { initTokenModule, getTokenInfo } from '../src/metadata/token';
import {
  startWatching,
  stopWatching,
  getWatched,
  runWatcherPollOnce,
  setWatcherBroadcaster,
} from '../src/coordination/watcher';
import { isValidSolanaAddress } from '../src/utils/solana';

const DEFAULT_TOKEN_MINT = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'; // WIF
const DEFAULT_MULTIPLIER = 12; // enough to trip the default [2, 5, 10]

function parseArgs(argv: string[]): {
  token: string;
  multiplier: number;
  seedOnly: boolean;
  keep: boolean;
} {
  const positional: string[] = [];
  let seedOnly = false;
  let keep = false;
  for (const a of argv) {
    if (a === '--seed-only') seedOnly = true;
    else if (a === '--keep') keep = true;
    else positional.push(a);
  }
  const token = positional[0] || DEFAULT_TOKEN_MINT;
  const multiplier = positional[1] ? Number(positional[1]) : DEFAULT_MULTIPLIER;
  return { token, multiplier, seedOnly, keep };
}

async function main(): Promise<number> {
  const { token, multiplier, seedOnly, keep } = parseArgs(process.argv.slice(2));

  if (!isValidSolanaAddress(token)) {
    console.error(`✗ "${token}" is not a valid base58 Solana address.`);
    return 2;
  }
  if (!Number.isFinite(multiplier) || multiplier <= 1) {
    console.error('✗ desiredMultiplier must be a number > 1 (e.g. 12).');
    return 2;
  }

  const config = loadConfig();
  configureLogger({ level: config.runtime.logLevel, logsDir: config.paths.logsDir });
  initDb(config.paths.dbFile);
  initHelius(config);
  initPriceModule(config);
  initTokenModule(config);

  const targets = config.coordination.mcThresholdMultipliers;
  const willTrip = targets.filter((t) => multiplier >= t);

  console.log('── MC threshold smoke test ───────────────────────────');
  console.log(`  token            : ${token}`);
  console.log(`  desiredMultiplier: ${multiplier}x`);
  console.log(`  configured tiers : [${targets.join(', ')}]`);
  console.log(`  expected to fire : ${willTrip.length ? willTrip.map((t) => t + 'x').join(', ') : '(none — raise the multiplier)'}`);
  console.log(`  mode             : ${seedOnly ? 'seed-only (live bot fires)' : 'immediate (send-only client)'}`);
  console.log('──────────────────────────────────────────────────────');

  // 1. Look up the token's REAL current market cap. This is the number the
  //    poller will fetch again (served from the 60s metadata cache, so it
  //    stays consistent between this call and the poll below).
  const info = await getTokenInfo(token);
  const liveMc = info.marketCapUsd;
  if (liveMc === null || !Number.isFinite(liveMc) || liveMc <= 0) {
    console.error(
      `✗ No usable market cap for ${info.symbol ?? token} (source: ${info.source}).\n` +
        '  MC is sourced from Birdeye, then DexScreener as a keyless fallback.\n' +
        '  Pick a token with active liquidity (the default WIF should resolve).'
    );
    closeDb();
    return 3;
  }

  // 2. Seed initial_market_cap so currentMc / initialMc == desiredMultiplier.
  //    Delete any existing row first so we control initial_market_cap AND reset
  //    thresholds_hit to '[]' (startWatching's upsert intentionally preserves
  //    those on conflict, which would make the test non-repeatable).
  // Nudge the denominator a hair so the realized multiplier (liveMc/initialMc)
  // lands just ABOVE the requested value rather than a float-rounded hair below
  // it — otherwise asking for exactly `5` could compute 4.9999… and skip the 5x
  // tier, disagreeing with the "expected to fire" preview above.
  const SAFETY = 1.0005;
  const initialMc = liveMc / (multiplier * SAFETY);
  stopWatching(token);
  startWatching({
    tokenAddress: token,
    tokenSymbol: info.symbol,
    alertId: null,
    watchDurationHours: config.coordination.watchDurationHours,
    initialMarketCap: initialMc,
  });

  console.log(`  live MC          : $${liveMc.toLocaleString()}`);
  console.log(`  seeded initial   : $${Math.round(initialMc).toLocaleString()} (so live = ${multiplier}x)`);

  if (seedOnly) {
    console.log(
      '\n✓ Seeded. Leave `npm run dev` running — the watcher will fire within ' +
        `${config.coordination.mcPollIntervalMinutes} min.`
    );
    console.log('  (Lower mcPollIntervalMinutes in config for a faster loop.)');
    closeDb();
    return 0;
  }

  // 3. Immediate mode: send through a polling:false client so we don't open a
  //    second long-poll against Telegram (that would 409 a running bot). Then
  //    run exactly one poll pass through the real production code path.
  const tg = new TelegramBot(config.telegram.botToken, { polling: false });
  setWatcherBroadcaster(async (text: string) => {
    for (const chatId of config.telegram.authorizedChatIds) {
      try {
        await tg.sendMessage(chatId, text);
      } catch (err) {
        console.error(`  ! send to ${chatId} failed: ${(err as Error).message}`);
      }
    }
  });

  console.log('\n→ Running one poll pass…');
  await runWatcherPollOnce(config.coordination);
  setWatcherBroadcaster(); // restore default

  const after = getWatched(token);
  const hit = after ? (JSON.parse(after.thresholds_hit || '[]') as number[]) : [];
  console.log(`✓ Poll complete. thresholds_hit now: [${hit.join(', ')}]`);
  console.log('  Check Telegram for the 🚀 ping(s).');
  console.log('  Re-run and you should get NO new pings (dedup via thresholds_hit).');

  if (!keep) {
    stopWatching(token);
    console.log('  Cleaned up the seeded watched row (pass --keep to leave it).');
  } else {
    console.log('  Left the seeded watched row in place (--keep).');
  }

  closeDb();
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err: Error) => {
    console.error('test-mc-threshold failed:', err.message);
    if (err.stack) console.error(err.stack);
    process.exit(1);
  });
