/**
 * Entry point.
 *
 * Boot order (matters):
 *   1. Load + validate config (crashes early on missing env)
 *   2. Configure logger
 *   3. Initialize SQLite (runs migrations)
 *   4. Initialize Helius + metadata modules
 *   5. Initialize Sheets + alert dispatcher
 *   6. Start Express webhook server
 *   7. Start Telegram bot (polling)
 *   8. Sync Helius webhook with current tracked wallets
 *   9. Start 6h webhook health monitor
 *  10. Install graceful-shutdown handlers
 */

import { loadConfig } from './config';
import { configureLogger, logger } from './utils/logger';
import { initDb, closeDb } from './db';
import { startWebhookServer, stopWebhookServer } from './webhook/server';
import { initTelegram, stopTelegram, broadcast, getBot } from './telegram/bot';
import { initHelius } from './utils/helius';
import { initPriceModule } from './metadata/price';
import { initTokenModule } from './metadata/token';
import { initHeliusWebhook, syncWebhook, verifyWebhookHealth } from './tracking/heliusWebhook';
import { getAllSubscribedAddresses } from './tracking/wallets';
import { initAlerts } from './tracking/alerts';
import { initSheets } from './journal/sheets';
import { startWatcherLoop, stopWatcherLoop } from './coordination/watcher';

const HEALTH_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
let _healthTimer: NodeJS.Timeout | null = null;

async function main(): Promise<void> {
  const config = loadConfig();

  configureLogger({ level: config.runtime.logLevel, logsDir: config.paths.logsDir });
  logger.info('Booting Solana wallet bot', {
    nodeEnv: config.runtime.nodeEnv,
    logLevel: config.runtime.logLevel,
    phase: 'C',
  });

  initDb(config.paths.dbFile);
  logger.info('SQLite initialized', { dbFile: config.paths.dbFile });

  initHelius(config);
  initPriceModule(config);
  initTokenModule(config);
  initHeliusWebhook(config);
  initSheets(config);
  initAlerts(config);

  await startWebhookServer(config);
  initTelegram(config);

  await registerHeliusWebhookOnBoot();
  startHealthMonitor();
  startWatcherLoop(config.coordination);

  try {
    await broadcast(
      '✅ Bot online (Phase C).\nTracking + alerts active.'
    );
  } catch (err) {
    logger.warn('Startup broadcast failed', { error: (err as Error).message });
  }

  installShutdownHandlers();
}

async function registerHeliusWebhookOnBoot(): Promise<void> {
  const subs = getAllSubscribedAddresses();
  if (subs.length === 0) {
    logger.info('No tracked wallets — skipping webhook sync on boot');
    return;
  }
  try {
    const rec = await syncWebhook(subs);
    logger.info('Helius webhook synced on boot', {
      webhookID: rec.webhookID,
      addresses: subs.length,
    });
  } catch (err) {
    logger.error('Helius webhook sync FAILED on boot', { error: (err as Error).message });
    // We don't crash — operator can /syncwebhook once issue is fixed.
  }
}

function startHealthMonitor(): void {
  _healthTimer = setInterval(async () => {
    try {
      const ok = await verifyWebhookHealth();
      if (ok) {
        logger.debug('Webhook health check OK');
        return;
      }
      logger.warn('Webhook health check FAILED — re-syncing');
      const subs = getAllSubscribedAddresses();
      const rec = await syncWebhook(subs);
      logger.info('Webhook re-synced after health failure', { webhookID: rec.webhookID });
      await notifyOperators(
        `⚠️ Helius webhook was missing/unhealthy; re-registered automatically. id=${rec.webhookID}`
      );
    } catch (err) {
      const message = (err as Error).message;
      logger.error('Webhook health check error', { error: message });
      await notifyOperators(`❌ Helius webhook health check + re-sync failed: ${message}`);
    }
  }, HEALTH_CHECK_INTERVAL_MS);
  // Don't keep the event loop alive on this alone.
  _healthTimer.unref?.();
  logger.info('Started webhook health monitor', {
    intervalHours: HEALTH_CHECK_INTERVAL_MS / 3_600_000,
  });
}

async function notifyOperators(text: string): Promise<void> {
  try {
    const bot = getBot();
    // Broadcast without crashing if bot isn't up.
    const { telegram } = loadConfig();
    for (const chatId of telegram.authorizedChatIds) {
      try { await bot.sendMessage(chatId, text); } catch { /* */ }
    }
  } catch {
    /* bot not initialized — nothing to do */
  }
}

function installShutdownHandlers(): void {
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down gracefully`);
    if (_healthTimer) {
      clearInterval(_healthTimer);
      _healthTimer = null;
    }
    try { stopWatcherLoop(); } catch (err) {
      logger.warn('Watcher stop error', { error: (err as Error).message });
    }
    try { await stopTelegram(); } catch (err) {
      logger.warn('Telegram stop error', { error: (err as Error).message });
    }
    try { await stopWebhookServer(); } catch (err) {
      logger.warn('Webhook server stop error', { error: (err as Error).message });
    }
    try { closeDb(); } catch (err) {
      logger.warn('DB close error', { error: (err as Error).message });
    }
    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', { message: err.message, stack: err.stack });
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', { reason: String(reason) });
  });
}

main().catch((err: Error) => {
  // eslint-disable-next-line no-console
  console.error('Fatal boot error:', err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
