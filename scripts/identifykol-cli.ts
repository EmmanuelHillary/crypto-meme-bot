/* eslint-disable no-console */
/**
 * identifykol-cli.ts — run the KOL fingerprint check from the terminal.
 *
 * Usage:
 *   npm run identifykol -- <wallet_address>
 *
 * Prints the same report the Telegram /identifykol command would.
 */

import { loadConfig } from '../src/config';
import { configureLogger } from '../src/utils/logger';
import { initDb, closeDb } from '../src/db';
import { initHelius } from '../src/utils/helius';
import { initPriceModule } from '../src/metadata/price';
import { initTokenModule } from '../src/metadata/token';
import { identifyKol } from '../src/coordination/identify';
import { formatIdentifyKol } from '../src/telegram/formatters';
import { isValidSolanaAddress } from '../src/utils/solana';

async function main(): Promise<number> {
  const wallet = process.argv[2];
  if (!wallet || !isValidSolanaAddress(wallet)) {
    console.error('Usage: npm run identifykol -- <wallet_address>');
    return 2;
  }
  const config = loadConfig();
  configureLogger({ level: config.runtime.logLevel, logsDir: config.paths.logsDir });
  initDb(config.paths.dbFile);
  initHelius(config);
  initPriceModule(config);
  initTokenModule(config);

  try {
    const report = await identifyKol(wallet, config);
    // Strip the triple-backticks for clean terminal output.
    const plain = formatIdentifyKol(report).replace(/^```\n|\n```$/g, '');
    console.log(plain);
    return report.verdict === 'kol' ? 0 : report.verdict === 'suspicious' ? 1 : 2;
  } catch (err) {
    console.error('identifykol failed:', (err as Error).message);
    return 3;
  } finally {
    closeDb();
  }
}

main().then((code) => process.exit(code));
