/**
 * Helius webhook signature validation.
 *
 * Helius sends the shared secret in the `Authorization` header by default
 * (it's the value you set when creating the webhook). We compare it
 * with constant-time equality to avoid timing attacks.
 *
 * If/when Helius adds HMAC-SHA256 signing in the future, switch this to
 * compare against `crypto.createHmac('sha256', secret).update(rawBody).digest('hex')`
 * — the rawBody is already captured in server.ts via the `verify` callback.
 */

import crypto from 'crypto';
import type { Request } from 'express';

export function verifyHeliusSignature(
  req: Request,
  _rawBody: Buffer | undefined,
  secret: string
): boolean {
  if (!secret) return false;

  const provided = (req.get('authorization') ?? req.get('Authorization') ?? '').trim();
  if (!provided) return false;

  // Constant-time compare. Buffers must be the same length, so shortcut
  // when they aren't.
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
