/**
 * Helius webhook registration.
 *
 * Helius's v0 webhook API:
 *   GET    /v0/webhooks?api-key=...
 *   POST   /v0/webhooks?api-key=...           (create)
 *   GET    /v0/webhooks/:id?api-key=...       (fetch one)
 *   PUT    /v0/webhooks/:id?api-key=...       (edit)
 *   DELETE /v0/webhooks/:id?api-key=...
 *
 * The id of "our" webhook is persisted in bot_state under
 * `helius_webhook_id` so we recognize it across restarts. If it ever goes
 * missing (someone deleted it from the Helius dashboard, or we're booting
 * a fresh DB on the same URL), syncWebhook() falls back to matching by
 * webhookURL before deciding to create a new one.
 *
 * transactionTypes:
 *   We subscribe to 'Any' rather than ['SWAP'] specifically because Phase B
 *   confirmed that OKX_DEX_ROUTER and PUMP_FUN swaps arrive WITHOUT
 *   type=SWAP. The downstream parser (swapDetector) filters dust and
 *   non-swap activity, so the wide subscription is safe.
 */

import axios from 'axios';
import type { AppConfig } from '../config';
import { getState, setState } from '../db';
import { logger } from '../utils/logger';
import { RateLimiter } from '../utils/rateLimiter';
import { withRetry } from '../utils/retry';

const WEBHOOK_STATE_KEY = 'helius_webhook_id';
const REST_BASE = 'https://api.helius.xyz/v0';

// Webhook admin endpoints are separate from the main RPC rate limit.
// Keep them gentle so we never block alert traffic.
const limiter = new RateLimiter({ tokensPerSecond: 2, burst: 2 });

let _apiKey: string | null = null;
let _webhookUrl: string | null = null;
let _authHeader: string | null = null;

export function initHeliusWebhook(config: AppConfig): void {
  _apiKey = config.helius.apiKey;
  _webhookUrl = config.helius.webhookUrl;
  _authHeader = config.helius.webhookSecret;
}

export interface HeliusWebhookRecord {
  webhookID: string;
  webhookURL: string;
  transactionTypes: string[];
  accountAddresses: string[];
  webhookType?: string;
  authHeader?: string;
  encoding?: string;
}

/**
 * Make sure exactly one webhook exists on Helius for our URL, subscribed
 * to the given address set. Idempotent — call after every wallet add /
 * remove / pause / resume.
 *
 * Returns the webhook record so callers can log id / address count.
 */
export async function syncWebhook(addresses: string[]): Promise<HeliusWebhookRecord> {
  ensureInitialized();
  const unique = Array.from(new Set(addresses));

  // 1. Try the cached id first.
  const cachedId = getState(WEBHOOK_STATE_KEY);
  if (cachedId) {
    try {
      const updated = await update(cachedId, unique);
      logger.info('Updated Helius webhook', {
        webhookID: cachedId,
        addresses: unique.length,
      });
      return updated;
    } catch (err) {
      // Stale id (manually deleted from Helius dashboard, etc.) — fall through.
      logger.warn('Cached Helius webhook id was stale; will look up by URL', {
        cachedId,
        error: (err as Error).message,
      });
      setState(WEBHOOK_STATE_KEY, '');
    }
  }

  // 2. Look up by URL to recover from a fresh DB.
  const list = await listWebhooks();
  const existing = list.find((w) => w.webhookURL === _webhookUrl);
  if (existing) {
    const updated = await update(existing.webhookID, unique);
    setState(WEBHOOK_STATE_KEY, updated.webhookID);
    logger.info('Re-bound to existing Helius webhook by URL', {
      webhookID: updated.webhookID,
      addresses: unique.length,
    });
    return updated;
  }

  // 3. Create fresh.
  const created = await create(unique);
  setState(WEBHOOK_STATE_KEY, created.webhookID);
  logger.info('Created Helius webhook', {
    webhookID: created.webhookID,
    addresses: unique.length,
  });
  return created;
}

/** Returns true if our stored webhook id still exists on Helius. */
export async function verifyWebhookHealth(): Promise<boolean> {
  ensureInitialized();
  const id = getState(WEBHOOK_STATE_KEY);
  if (!id) return false;
  try {
    await getWebhook(id);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Raw API
// ---------------------------------------------------------------------------

export async function listWebhooks(): Promise<HeliusWebhookRecord[]> {
  ensureInitialized();
  await limiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.get(`${REST_BASE}/webhooks`, {
        params: { 'api-key': _apiKey ?? '' },
        timeout: 15_000,
      });
      return Array.isArray(res.data) ? (res.data as HeliusWebhookRecord[]) : [];
    },
    { label: 'heliusWebhook.list' }
  );
}

export async function getWebhook(id: string): Promise<HeliusWebhookRecord> {
  ensureInitialized();
  await limiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.get(`${REST_BASE}/webhooks/${id}`, {
        params: { 'api-key': _apiKey ?? '' },
        timeout: 15_000,
      });
      return res.data as HeliusWebhookRecord;
    },
    { label: 'heliusWebhook.get' }
  );
}

async function create(addresses: string[]): Promise<HeliusWebhookRecord> {
  await limiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.post(
        `${REST_BASE}/webhooks`,
        buildPayload(addresses),
        { params: { 'api-key': _apiKey ?? '' }, timeout: 20_000 }
      );
      return res.data as HeliusWebhookRecord;
    },
    { label: 'heliusWebhook.create' }
  );
}

async function update(id: string, addresses: string[]): Promise<HeliusWebhookRecord> {
  await limiter.acquire();
  return withRetry(
    async () => {
      const res = await axios.put(
        `${REST_BASE}/webhooks/${id}`,
        buildPayload(addresses),
        { params: { 'api-key': _apiKey ?? '' }, timeout: 20_000 }
      );
      return res.data as HeliusWebhookRecord;
    },
    { label: 'heliusWebhook.update' }
  );
}

export async function deleteWebhook(id: string): Promise<void> {
  ensureInitialized();
  await limiter.acquire();
  await withRetry(
    async () => {
      await axios.delete(`${REST_BASE}/webhooks/${id}`, {
        params: { 'api-key': _apiKey ?? '' },
        timeout: 15_000,
      });
    },
    { label: 'heliusWebhook.delete' }
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildPayload(addresses: string[]): Record<string, unknown> {
  return {
    webhookURL: _webhookUrl,
    transactionTypes: ['Any'],
    accountAddresses: addresses,
    webhookType: 'enhanced',
    authHeader: _authHeader,
    encoding: 'jsonParsed',
  };
}

function ensureInitialized(): void {
  if (!_apiKey || !_webhookUrl || !_authHeader) {
    throw new Error('initHeliusWebhook(config) must be called before any webhook API call');
  }
}
