/* eslint-disable no-console */
/**
 * vet-cli.ts — run a single wallet through the vetting pipeline
 * without going through Telegram.
 *
 * Usage:
 *   npm run vet -- <wallet_address> [--debug] [--force]
 *
 * Flags:
 *   --debug   dump per-token PnL breakdown
 *   --force   ignore tx_cache for this wallet (force fresh Helius fetch)
 *
 * Exits 0 on PASS, 1 on FAIL, 2 on error.
 */

import { loadConfig } from '../src/config';
import { configureLogger, logger } from '../src/utils/logger';
import { initDb, closeDb } from '../src/db';
import { initHelius } from '../src/utils/helius';
import { initPriceModule } from '../src/metadata/price';
import { initTokenModule } from '../src/metadata/token';
import { runForWallet } from '../src/vetting/runner';
import { isValidSolanaAddress } from '../src/utils/solana';

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const positional = argv.filter((a) => !a.startsWith('--'));

  if (positional.length !== 1) {
    console.error('Usage: npm run vet -- <wallet_address> [--debug] [--force]');
    return 2;
  }
  const wallet = positional[0];
  if (!isValidSolanaAddress(wallet)) {
    console.error('Invalid Solana address:', wallet);
    return 2;
  }

  const config = loadConfig();
  configureLogger({ level: config.runtime.logLevel, logsDir: config.paths.logsDir });
  initDb(config.paths.dbFile);
  initHelius(config);
  initPriceModule(config);
  initTokenModule(config);

  logger.info('CLI vet starting', { wallet, force: flags.has('--force') });

  try {
    const report = await runForWallet(wallet, {
      config,
      forceRefresh: flags.has('--force'),
      onProgress: (p) => {
        process.stderr.write(`  → ${p.step}${p.fetched ? ` (${p.fetched})` : ''}\n`);
      },
    });

    console.log('');
    console.log(report.plain);

    if (flags.has('--debug')) {
      console.log('');
      console.log('--- per-token breakdown (trading only — stablecoins excluded) ---');
      for (const t of report.perToken) {
        console.log(
          `  ${t.mint.slice(0, 6)}…${t.mint.slice(-4)}  ${t.buys}B/${t.sells}S  ` +
            `cost=${t.costBasisSol.toFixed(4)}SOL  proceeds=${t.proceedsSol.toFixed(4)}SOL  ` +
            `PnL=${t.realizedPnlUsd === null ? 'N/A' : '$' + t.realizedPnlUsd.toFixed(2)}  ` +
            `closed=${t.isClosed}`
        );
      }
      const cash = report.cashMovements ?? [];
      if (cash.length > 0) {
        console.log('');
        console.log(`--- cash movements (${cash.length}, excluded from PnL) ---`);
        // Aggregate per stablecoin so the section stays readable.
        const byMint = new Map<string, { buys: number; sells: number; solIn: number; solOut: number }>();
        for (const s of cash) {
          const cur = byMint.get(s.tokenMint) ?? { buys: 0, sells: 0, solIn: 0, solOut: 0 };
          if (s.action === 'BUY') {
            cur.buys += 1;
            cur.solOut += s.solAmount;
          } else {
            cur.sells += 1;
            cur.solIn += s.solAmount;
          }
          byMint.set(s.tokenMint, cur);
        }
        for (const [mint, c] of byMint.entries()) {
          console.log(
            `  ${mint.slice(0, 6)}…${mint.slice(-4)}  ${c.buys}B/${c.sells}S  ` +
              `SOL out=${c.solOut.toFixed(4)}  SOL in=${c.solIn.toFixed(4)}  ` +
              `net=${(c.solIn - c.solOut).toFixed(4)} SOL`
          );
        }
      }
    }

    return report.verdict === 'PASS' ? 0 : 1;
  } catch (err) {
    console.error('Vetting failed:', (err as Error).message);
    return 2;
  } finally {
    closeDb();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(2);
  });
