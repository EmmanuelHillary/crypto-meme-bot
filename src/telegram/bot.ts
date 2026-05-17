/**
 * Telegram bot bootstrap.
 *
 * Uses long polling — simpler than webhooks for the bot itself, and avoids
 * needing two public HTTPS endpoints (we already need one for Helius).
 *
 * Authorization is enforced as the very first thing on every incoming
 * message via `withAuth`. Unknown chat IDs get one curt reply and are
 * otherwise silently ignored.
 */

import TelegramBot from 'node-telegram-bot-api';
import type { AppConfig } from '../config';
import { logger } from '../utils/logger';
import { registerCommands } from './commands';

let _bot: TelegramBot | null = null;
let _authorizedIds: Set<number> = new Set();
const _unauthorizedNotified: Set<number> = new Set();

export function initTelegram(config: AppConfig): TelegramBot {
  if (_bot) return _bot;

  _authorizedIds = new Set(config.telegram.authorizedChatIds);

  const bot = new TelegramBot(config.telegram.botToken, {
    polling: {
      autoStart: true,
      interval: 1000,
      params: { timeout: 30 },
    },
  });

  bot.on('polling_error', (err) => {
    logger.error('Telegram polling error', { message: err.message });
  });

  bot.on('webhook_error', (err) => {
    logger.error('Telegram webhook error', { message: err.message });
  });

  registerCommands(bot, config);

  _bot = bot;
  logger.info('Telegram bot started (long polling)', {
    authorizedChatIds: config.telegram.authorizedChatIds,
  });
  return bot;
}

export function getBot(): TelegramBot {
  if (!_bot) throw new Error('Telegram bot not initialized. Call initTelegram(config) first.');
  return _bot;
}

/**
 * Wraps a command handler with the authorization check.
 *
 * Behaviour for an unknown chat:
 *   - first message: one "Unauthorized" reply
 *   - subsequent messages: silently dropped (avoids becoming a free echo bot
 *     that spammers can abuse to send unsolicited replies)
 */
export function withAuth(
  handler: (msg: TelegramBot.Message, match: RegExpExecArray | null) => Promise<void> | void
): (msg: TelegramBot.Message, match: RegExpExecArray | null) => Promise<void> {
  return async (msg, match) => {
    const chatId = msg.chat.id;
    if (!_authorizedIds.has(chatId)) {
      if (!_unauthorizedNotified.has(chatId)) {
        _unauthorizedNotified.add(chatId);
        try {
          await getBot().sendMessage(chatId, 'Unauthorized.');
        } catch {
          /* ignore — they may have blocked the bot */
        }
        logger.warn('Unauthorized Telegram chat attempted to use bot', {
          chatId,
          username: msg.from?.username,
        });
      }
      return;
    }
    try {
      await handler(msg, match);
    } catch (err) {
      logger.error('Telegram handler threw', { error: (err as Error).message });
      try {
        await getBot().sendMessage(chatId, `❌ Internal error: ${(err as Error).message}`);
      } catch {
        /* ignore */
      }
    }
  };
}

/**
 * Send a plain message to all authorized chats. Used for broadcasts
 * (alerts, critical errors). Failures per-chat are swallowed and logged.
 */
export async function broadcast(text: string, opts?: TelegramBot.SendMessageOptions): Promise<void> {
  const bot = getBot();
  for (const chatId of _authorizedIds) {
    try {
      await bot.sendMessage(chatId, text, opts);
    } catch (err) {
      logger.warn('Failed to deliver broadcast', { chatId, error: (err as Error).message });
    }
  }
}

/** Stops polling — used in graceful shutdown. */
export async function stopTelegram(): Promise<void> {
  if (!_bot) return;
  try {
    await _bot.stopPolling({ cancel: true });
  } catch (err) {
    logger.warn('Error stopping Telegram polling', { error: (err as Error).message });
  }
  _bot = null;
}
