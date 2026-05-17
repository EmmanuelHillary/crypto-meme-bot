/**
 * Stablecoin + cash-equivalent allowlist.
 *
 * When a wallet swaps SOL ↔ USDC (or any other stable / liquid staking
 * derivative), the wallet is *parking* funds, not opening a meme-trade.
 * The real trading positions are whatever the wallet then buys with that
 * USDC. Treating USDC as a tradeable position dragged the test wallet's
 * realized PnL by ~$55k (a spurious "USDC loss" on every SOL→USDC park).
 *
 * Anything in this set is excluded from:
 *   - total swap trades count
 *   - unique tokens count
 *   - average hold time
 *   - PnL math
 *   - biggest win / loss
 *
 * Add more mints as you encounter them in the wild — the bot won't blow
 * up on unknown mints, they'll just count as trades.
 */

export const STABLECOIN_MINTS: ReadonlySet<string> = new Set([
  // USD stables
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  'USDH1SM1ojwWUga67PGrgFWUHibbjqMvuMaDkRJTgkX',  // USDH
  'USDrbBQwQbQ2oWHUPfA8QBHcyVxKUq1xHyXsSLKdUq2',  // USDR (Real Yield)

  // Liquid SOL stakes — economically equivalent to SOL, not a trade
  'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',  // Marinade mSOL
  'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // JitoSOL
  '7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj', // Lido stSOL
  'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1',  // BlazeStake bSOL
  'BNso1VUJnh4zcfpZa6986Ea66P6TCp59hvtNJ8b1X85',  // bSOL alt
  'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v',  // JupSOL

  // Other non-meme reference assets
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // Wormhole ETH
]);

export function isStablecoinOrCashEquivalent(mint: string): boolean {
  return STABLECOIN_MINTS.has(mint);
}
