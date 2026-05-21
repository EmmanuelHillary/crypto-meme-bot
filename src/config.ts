/**
 * Loads .env + JSON config files.
 *
 * Fails fast at startup if any required env var is missing — better to crash
 * on boot than to silently swallow a misconfiguration and discover it when
 * the first webhook hits production.
 */

import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

dotenv.config();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface VettingConfig {
  lookbackDays: number;
  thresholds: {
    minRealizedPnlUsd: number;
    minWinRate: number;
    minTradesPerMonth: number;
    maxTradesPerMonth: number;
    minAverageHoldTimeMinutes: number;
    minUniqueTokens: number;
  };
  fundingTrace: {
    maxHops: number;
    treatAsInformational: boolean;
  };
  sniperDetection: {
    slotToleranceForLaunchBuy: number;
    warnIfSniperBuyPctAbove: number;
  };
  verdict: {
    passIfCriteriaMetAtLeast: number;
    criteriaTotal: number;
  };
}

export interface CexAddress {
  address: string;
  name: string;
}

export interface SeedWallet {
  address: string;
  nickname: string;
  notes?: string;
  category?: 'trader' | 'kol';
}

export interface CoordinationConfig {
  windowHours: number;
  minWalletThreshold: number;
  ignoreSmallReceipts: boolean;
  minReceiptUsdValue: number;
  kolFreshnessRequiredDays: number;
  watchDurationHours: number;
  mcThresholdMultipliers: number[];
  mcPollIntervalMinutes: number;
  muteAlertsHours: number;
}

export interface IgnoredToken {
  mint: string;
  symbol?: string;
  reason?: string;
}

export interface AppConfig {
  helius: {
    apiKey: string;
    webhookSecret: string;
    webhookUrl: string;
  };
  telegram: {
    botToken: string;
    authorizedChatIds: number[];
  };
  google: {
    sheetsId: string;
    serviceAccountPath: string;
    sheetsTab: string;
  };
  birdeye: {
    apiKey: string | null;
  };
  server: {
    port: number;
    webhookPath: string;
  };
  runtime: {
    nodeEnv: 'development' | 'production' | 'test';
    logLevel: 'error' | 'warn' | 'info' | 'debug';
    displayTimezone: string;
  };
  paths: {
    projectRoot: string;
    dataDir: string;
    logsDir: string;
    txCacheDir: string;
    exportsDir: string;
    dbFile: string;
    configDir: string;
  };
  vetting: VettingConfig;
  cexAddresses: CexAddress[];
  seedWallets: SeedWallet[];
  coordination: CoordinationConfig;
  ignoredTokens: IgnoredToken[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireEnv(key: string): string {
  const value = process.env[key];
  if (value === undefined || value === '') {
    throw new Error(
      `Missing required environment variable: ${key}. Copy .env.example to .env and fill in the value.`
    );
  }
  return value;
}

function optionalEnv(key: string, fallback: string | null = null): string | null {
  const value = process.env[key];
  return value === undefined || value === '' ? fallback : value;
}

function parseChatIds(raw: string): number[] {
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => {
      const n = Number(s);
      if (!Number.isFinite(n) || !Number.isInteger(n)) {
        throw new Error(`TELEGRAM_AUTHORIZED_CHAT_IDS contains non-integer value: ${s}`);
      }
      return n;
    });
  if (ids.length === 0) {
    throw new Error('TELEGRAM_AUTHORIZED_CHAT_IDS is empty — at least one chat ID is required.');
  }
  return ids;
}

function readJson<T>(filePath: string): T {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Config file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new Error(`Failed to parse JSON config at ${filePath}: ${(err as Error).message}`);
  }
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

let cached: AppConfig | null = null;

export function loadConfig(): AppConfig {
  if (cached) return cached;

  const projectRoot = path.resolve(__dirname, '..');
  const configDir = path.join(projectRoot, 'config');
  const dataDir = path.join(projectRoot, 'data');
  const logsDir = path.join(projectRoot, 'logs');
  const txCacheDir = path.join(dataDir, 'tx-cache');
  const exportsDir = path.join(dataDir, 'exports');

  // Make sure runtime dirs exist before anything tries to write to them.
  ensureDir(dataDir);
  ensureDir(logsDir);
  ensureDir(txCacheDir);
  ensureDir(exportsDir);

  const nodeEnvRaw = optionalEnv('NODE_ENV', 'development') ?? 'development';
  if (!['development', 'production', 'test'].includes(nodeEnvRaw)) {
    throw new Error(`NODE_ENV must be development | production | test, got: ${nodeEnvRaw}`);
  }
  const logLevelRaw = optionalEnv('LOG_LEVEL', 'info') ?? 'info';
  if (!['error', 'warn', 'info', 'debug'].includes(logLevelRaw)) {
    throw new Error(`LOG_LEVEL must be error | warn | info | debug, got: ${logLevelRaw}`);
  }

  const portStr = optionalEnv('WEBHOOK_PORT', '3000') ?? '3000';
  const port = Number(portStr);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`WEBHOOK_PORT must be a valid port number, got: ${portStr}`);
  }

  const config: AppConfig = {
    helius: {
      apiKey: requireEnv('HELIUS_API_KEY'),
      webhookSecret: requireEnv('HELIUS_WEBHOOK_SECRET'),
      webhookUrl: requireEnv('HELIUS_WEBHOOK_URL'),
    },
    telegram: {
      botToken: requireEnv('TELEGRAM_BOT_TOKEN'),
      authorizedChatIds: parseChatIds(requireEnv('TELEGRAM_AUTHORIZED_CHAT_IDS')),
    },
    google: {
      sheetsId: requireEnv('GOOGLE_SHEETS_ID'),
      serviceAccountPath: optionalEnv('GOOGLE_SERVICE_ACCOUNT_PATH', './service-account.json')!,
      sheetsTab: optionalEnv('GOOGLE_SHEETS_TAB', 'Trades')!,
    },
    birdeye: {
      apiKey: optionalEnv('BIRDEYE_API_KEY'),
    },
    server: {
      port,
      webhookPath: optionalEnv('WEBHOOK_PATH', '/helius-webhook')!,
    },
    runtime: {
      nodeEnv: nodeEnvRaw as AppConfig['runtime']['nodeEnv'],
      logLevel: logLevelRaw as AppConfig['runtime']['logLevel'],
      displayTimezone: optionalEnv('DISPLAY_TIMEZONE', 'Africa/Lagos')!,
    },
    paths: {
      projectRoot,
      dataDir,
      logsDir,
      txCacheDir,
      exportsDir,
      dbFile: path.join(dataDir, 'bot.db'),
      configDir,
    },
    vetting: readJson<VettingConfig>(path.join(configDir, 'vetting-config.json')),
    cexAddresses: readJson<CexAddress[]>(path.join(configDir, 'cex-addresses.json')),
    seedWallets: fs.existsSync(path.join(configDir, 'wallets.json'))
      ? readJson<SeedWallet[]>(path.join(configDir, 'wallets.json'))
      : [],
    coordination: fs.existsSync(path.join(configDir, 'coordination-config.json'))
      ? readJson<CoordinationConfig>(path.join(configDir, 'coordination-config.json'))
      : {
          windowHours: 4,
          minWalletThreshold: 3,
          ignoreSmallReceipts: true,
          minReceiptUsdValue: 50,
          kolFreshnessRequiredDays: 30,
          watchDurationHours: 48,
          mcThresholdMultipliers: [2, 5, 10],
          mcPollIntervalMinutes: 5,
          muteAlertsHours: 24,
        },
    ignoredTokens: fs.existsSync(path.join(configDir, 'ignored-tokens.json'))
      ? readJson<IgnoredToken[]>(path.join(configDir, 'ignored-tokens.json'))
      : [],
  };

  cached = config;
  return config;
}

/**
 * Test helper — wipes the cached config so re-loading picks up env changes.
 * Not used in production.
 */
export function _resetConfigForTests(): void {
  cached = null;
}
