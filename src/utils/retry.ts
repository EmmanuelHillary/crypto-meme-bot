/**
 * Exponential backoff retry helper.
 *
 * Defaults: 4 attempts (1 try + 3 retries), starting at 2s, doubling each time:
 *   2s, 4s, 8s — total max wait ~14s before final failure.
 *
 * The `shouldRetry` predicate decides whether an error is worth retrying.
 * Default behavior: retry on HTTP 429 (rate limited) and 5xx, plus network
 * errors (ECONNRESET / ETIMEDOUT / ENOTFOUND). 4xx other than 429 are NOT
 * retried — they indicate a client bug we can't fix by waiting.
 */

import { logger } from './logger';

export interface RetryOptions {
  attempts?: number; // total attempts including the first
  baseDelayMs?: number; // delay before the first retry
  maxDelayMs?: number; // cap per individual delay
  shouldRetry?: (err: unknown) => boolean;
  /** Optional human-readable label for log messages. */
  label?: string;
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 4;
  const baseDelay = opts.baseDelayMs ?? 2000;
  const maxDelay = opts.maxDelayMs ?? 16000;
  const shouldRetry = opts.shouldRetry ?? defaultShouldRetry;
  const label = opts.label ?? 'op';

  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const isLast = attempt === attempts;
      if (isLast || !shouldRetry(err)) {
        throw err;
      }
      const delay = Math.min(baseDelay * Math.pow(2, attempt - 1), maxDelay);
      logger.warn(
        `[retry] ${label} attempt ${attempt}/${attempts} failed; retrying in ${delay}ms`,
        { error: errorToInfo(err) }
      );
      await sleep(delay);
    }
  }
  // Unreachable, but TS doesn't know.
  throw lastErr;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultShouldRetry(err: unknown): boolean {
  // axios-style error shape — checked structurally so we don't import axios here.
  const e = err as {
    response?: { status?: number };
    code?: string;
    isAxiosError?: boolean;
  };
  if (e?.response?.status !== undefined) {
    const s = e.response.status;
    return s === 429 || (s >= 500 && s < 600);
  }
  if (typeof e?.code === 'string') {
    return ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(e.code);
  }
  return false;
}

function errorToInfo(err: unknown): unknown {
  if (err instanceof Error) {
    return { message: err.message, name: err.name };
  }
  return err;
}
