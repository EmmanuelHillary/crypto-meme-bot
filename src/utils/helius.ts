/**
 * Singleton Helius client.
 *
 * Wraps two surfaces:
 *   - Mainnet RPC (https://mainnet.helius-rpc.com)
 *   - Enhanced/Webhooks REST (https://api.helius.xyz/v0)
 *
 * Every outbound call goes through the shared rate limiter (8 req/sec by
 * default — Helius free tier is 10/sec) and the retry helper for 429/5xx.
 *
 * Phase B uses:
 *   - getEnhancedTransactions(address, before?)  -> SWAP/TRANSFER history
 *   - getTransaction(signature)                  -> single parsed tx (for fund-trace)
 *   - getSignaturesForAddress(address, ...)      -> for fund-trace pagination
 *   - getMintCreationSlot(mint)                  -> for sniper detection
 */

import axios, { type AxiosInstance } from 'axios';
import type { AppConfig } from '../config';
import { RateLimiter } from './rateLimiter';
import { withRetry } from './retry';
import { logger } from './logger';

let _client: HeliusClient | null = null;

export interface HeliusEnhancedTx {
  signature: string;
  slot: number;
  timestamp: number; // unix seconds
  type?: string; // SWAP, TRANSFER, NFT_*, etc.
  source?: string; // JUPITER, RAYDIUM, etc.
  fee?: number;
  feePayer?: string;
  description?: string;
  transactionError?: { error: string } | null;
  events?: {
    swap?: HeliusSwapEvent;
    [k: string]: unknown;
  };
  tokenTransfers?: HeliusTokenTransfer[];
  nativeTransfers?: HeliusNativeTransfer[];
  accountData?: HeliusAccountData[];
  [k: string]: unknown;
}

export interface HeliusSwapEvent {
  nativeInput?: { account: string; amount: string };
  nativeOutput?: { account: string; amount: string };
  tokenInputs?: Array<{
    userAccount: string;
    tokenAccount: string;
    mint: string;
    rawTokenAmount: { tokenAmount: string; decimals: number };
  }>;
  tokenOutputs?: Array<{
    userAccount: string;
    tokenAccount: string;
    mint: string;
    rawTokenAmount: { tokenAmount: string; decimals: number };
  }>;
  innerSwaps?: Array<unknown>;
  [k: string]: unknown;
}

export interface HeliusTokenTransfer {
  fromUserAccount: string;
  toUserAccount: string;
  fromTokenAccount?: string;
  toTokenAccount?: string;
  tokenAmount: number;
  mint: string;
  tokenStandard?: string;
}

export interface HeliusNativeTransfer {
  fromUserAccount: string;
  toUserAccount: string;
  amount: number; // lamports
}

export interface HeliusAccountData {
  account: string;
  nativeBalanceChange: number; // lamports (signed)
  tokenBalanceChanges?: Array<{
    userAccount: string;
    tokenAccount: string;
    mint: string;
    rawTokenAmount: { tokenAmount: string; decimals: number };
  }>;
}

export class HeliusClient {
  private rest: AxiosInstance;
  private rpc: AxiosInstance;
  private limiter: RateLimiter;
  private apiKey: string;

  constructor(apiKey: string, opts: { tokensPerSecond?: number } = {}) {
    this.apiKey = apiKey;
    // 5 req/sec keeps us comfortably under the free-tier 10/sec ceiling
    // even when a heavily-dusted wallet forces hundreds of pages back-to-back.
    this.limiter = new RateLimiter({ tokensPerSecond: opts.tokensPerSecond ?? 5 });

    this.rest = axios.create({
      baseURL: 'https://api.helius.xyz/v0',
      timeout: 20_000,
      headers: { 'content-type': 'application/json' },
    });
    this.rpc = axios.create({
      baseURL: `https://mainnet.helius-rpc.com/?api-key=${apiKey}`,
      timeout: 20_000,
      headers: { 'content-type': 'application/json' },
    });
  }

  // -----------------------------------------------------------------
  // Enhanced REST
  // -----------------------------------------------------------------

  /**
   * Page of enhanced transactions for an address, newest-first.
   * Helius caps at 100 per page; pass `before=<lastSig>` to paginate.
   */
  async getEnhancedTransactions(
    address: string,
    opts: { before?: string; until?: string; limit?: number } = {}
  ): Promise<HeliusEnhancedTx[]> {
    const params: Record<string, string | number> = {
      'api-key': this.apiKey,
      limit: opts.limit ?? 100,
    };
    if (opts.before) params.before = opts.before;
    if (opts.until) params.until = opts.until;

    return this.callRest(`/addresses/${address}/transactions`, params, 'getEnhancedTransactions');
  }

  /**
   * Parse a list of signatures via the bulk parser.
   * Used when we already have signatures (e.g. from RPC) but need enhanced shape.
   */
  async parseTransactions(signatures: string[]): Promise<HeliusEnhancedTx[]> {
    if (signatures.length === 0) return [];
    if (signatures.length > 100) {
      throw new Error('parseTransactions: max 100 signatures per call');
    }
    await this.limiter.acquire();
    return withRetry(
      async () => {
        const res = await this.rest.post(
          `/transactions?api-key=${this.apiKey}`,
          { transactions: signatures }
        );
        return res.data as HeliusEnhancedTx[];
      },
      { label: 'helius.parseTransactions' }
    );
  }

  // -----------------------------------------------------------------
  // RPC
  // -----------------------------------------------------------------

  async getSignaturesForAddress(
    address: string,
    opts: { before?: string; until?: string; limit?: number } = {}
  ): Promise<Array<{ signature: string; slot: number; blockTime: number | null; err: unknown }>> {
    const params: Record<string, unknown> = { limit: opts.limit ?? 1000 };
    if (opts.before) params.before = opts.before;
    if (opts.until) params.until = opts.until;
    const res = await this.callRpc<
      Array<{ signature: string; slot: number; blockTime: number | null; err: unknown }>
    >('getSignaturesForAddress', [address, params]);
    return res;
  }

  async getTransaction(signature: string): Promise<unknown> {
    return this.callRpc('getTransaction', [
      signature,
      { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' },
    ]);
  }

  /**
   * Mint creation slot via getSignaturesForAddress on the mint itself,
   * walking back to the *oldest* signature. Cached by the caller.
   */
  async getMintCreationSlot(mint: string): Promise<number | null> {
    let before: string | undefined = undefined;
    let oldest: { signature: string; slot: number } | null = null;
    // Walk pages backwards. Most mints have <1000 sigs; cap at 5 pages safety.
    for (let page = 0; page < 5; page++) {
      const sigs = await this.getSignaturesForAddress(mint, { before, limit: 1000 });
      if (sigs.length === 0) break;
      oldest = { signature: sigs[sigs.length - 1].signature, slot: sigs[sigs.length - 1].slot };
      if (sigs.length < 1000) break;
      before = sigs[sigs.length - 1].signature;
    }
    return oldest ? oldest.slot : null;
  }

  // -----------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------

  private async callRest<T = HeliusEnhancedTx[]>(
    pathname: string,
    params: Record<string, unknown>,
    label: string
  ): Promise<T> {
    await this.limiter.acquire();
    return withRetry(
      async () => {
        const res = await this.rest.get(pathname, { params });
        return res.data as T;
      },
      { label: `helius.${label}` }
    );
  }

  private async callRpc<T>(method: string, params: unknown[]): Promise<T> {
    await this.limiter.acquire();
    return withRetry(
      async () => {
        const res = await this.rpc.post('', { jsonrpc: '2.0', id: 1, method, params });
        if (res.data.error) {
          const e = new Error(`RPC ${method} failed: ${JSON.stringify(res.data.error)}`);
          // Tag this as a 4xx-style error so retry-helper doesn't loop on bad params.
          (e as Error & { response?: { status: number } }).response = { status: 400 };
          throw e;
        }
        return res.data.result as T;
      },
      { label: `helius.rpc.${method}` }
    );
  }
}

export function initHelius(config: AppConfig): HeliusClient {
  if (_client) return _client;
  _client = new HeliusClient(config.helius.apiKey);
  logger.info('Helius client initialized');
  return _client;
}

export function getHelius(): HeliusClient {
  if (!_client) throw new Error('Helius client not initialized. Call initHelius(config) first.');
  return _client;
}
