/**
 * Solana primitives — kept lean to avoid pulling in @solana/web3.js
 * (which has a large dep tree we don't need for read-only work).
 */

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_RE = new RegExp(`^[${BASE58_ALPHABET}]+$`);

/** SPL native SOL "mint" — used by Helius enhanced parser to denote SOL legs. */
export const SOL_MINT = 'So11111111111111111111111111111111111111112';

/** 1 SOL = 1e9 lamports. */
export const LAMPORTS_PER_SOL = 1_000_000_000;

/**
 * True if the string is a plausible Solana base58 address.
 * Length range covers the 32-byte pubkey encoding (typically 32–44 chars).
 */
export function isValidSolanaAddress(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  if (s.length < 32 || s.length > 44) return false;
  return BASE58_RE.test(s);
}

/**
 * Throw if not a valid address. Use at the boundary of any user input
 * before issuing an RPC call.
 */
export function assertValidAddress(s: unknown, label = 'address'): asserts s is string {
  if (!isValidSolanaAddress(s)) {
    throw new Error(`Invalid Solana ${label}: ${String(s).slice(0, 64)}`);
  }
}

export function lamportsToSol(lamports: number | bigint): number {
  const n = typeof lamports === 'bigint' ? Number(lamports) : lamports;
  return n / LAMPORTS_PER_SOL;
}

/** "ABCD...WXYZ" form for compact display. */
export function shortAddress(addr: string): string {
  if (addr.length <= 10) return addr;
  return `${addr.slice(0, 4)}...${addr.slice(-4)}`;
}
