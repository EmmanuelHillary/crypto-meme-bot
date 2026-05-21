/**
 * Inline keyboard builders.
 *
 * callback_data is encoded as `<action>:<arg>` so commands.ts can parse it
 * with a single split. Telegram caps callback_data at 64 bytes, so wallet
 * addresses (~44 chars) fit alongside short action prefixes.
 *
 * Action prefixes:
 *   vet:add:<addr>       -> add wallet to tracking         (Phase C)
 *   vet:export:<addr>    -> export latest report
 *   vet:revet:<addr>     -> re-run with cache clear
 *   vet:hist:<addr>      -> show history
 *   alert:mute:<addr>    -> mute future alerts             (Phase C)
 *   alert:note:<sig>     -> begin add-note flow            (Phase D)
 */

import type TelegramBot from 'node-telegram-bot-api';

export type InlineKeyboard = TelegramBot.InlineKeyboardMarkup;

export function emptyKeyboard(): InlineKeyboard {
  return { inline_keyboard: [] };
}

/** Buttons attached to a vetting report message. */
export function vettingReportKeyboard(walletAddress: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [
        { text: '➕ Add to tracking', callback_data: `vet:add:${walletAddress}` },
        { text: '📄 Export', callback_data: `vet:export:${walletAddress}` },
      ],
      [
        { text: '🔄 Re-vet', callback_data: `vet:revet:${walletAddress}` },
        { text: '📊 History', callback_data: `vet:hist:${walletAddress}` },
      ],
    ],
  };
}

/** Buttons attached to a live alert. Phase C populates the URL fields. */
export function alertKeyboard(args: {
  walletAddress: string;
  tokenAddress: string;
  signature: string;
}): InlineKeyboard {
  return {
    inline_keyboard: [
      [
        {
          text: '📈 DexScreener',
          url: `https://dexscreener.com/solana/${args.tokenAddress}`,
        },
        {
          text: '🔍 Rugcheck',
          url: `https://rugcheck.xyz/tokens/${args.tokenAddress}`,
        },
      ],
      [
        {
          text: '👤 GMGN wallet',
          url: `https://gmgn.ai/sol/address/${args.walletAddress}`,
        },
        {
          text: '🔕 Mute wallet',
          callback_data: `alert:mute:${args.walletAddress}`,
        },
      ],
      [
        {
          text: '📝 Add note',
          callback_data: `alert:note:${args.signature}`,
        },
      ],
    ],
  };
}

/**
 * Buttons attached to a Phase D coordination alert.
 *
 * Action prefixes:
 *   coord:watch:<tokenAddress>:<alertId>   -> add to watched_tokens
 *   coord:mute                              -> mute coord alerts for 24h
 */
export function coordinationKeyboard(args: {
  tokenAddress: string;
  alertId: number;
}): InlineKeyboard {
  return {
    inline_keyboard: [
      [
        { text: '📈 DexScreener', url: `https://dexscreener.com/solana/${args.tokenAddress}` },
        { text: '🔍 Rugcheck', url: `https://rugcheck.xyz/tokens/${args.tokenAddress}` },
        { text: '🗺 Bubblemaps', url: `https://app.bubblemaps.io/sol/token/${args.tokenAddress}` },
      ],
      [
        { text: '👀 Watch Token', callback_data: `coord:watch:${args.tokenAddress}:${args.alertId}` },
        { text: '🔕 Mute Coordination Alerts (24h)', callback_data: 'coord:mute' },
      ],
    ],
  };
}
