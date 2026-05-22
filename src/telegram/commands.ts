/**
 * Telegram command registration.
 *
 * Phase A: /start, /help, /status, /pause, /resume, /logs.
 * Phase B: /vet, /vetbatch, /vethistory, /export, /exportbatch + vet callbacks.
 * Phase C: /addwallet, /removewallet, /wallets, /pausewallet, /resumewallet,
 *           /recent, /syncwebhook, /sheetstest + alert callbacks (mute, note).
 *
 * All handlers are wrapped in `withAuth`. Callback queries do their own
 * auth check (callbacks don't go through `withAuth`).
 */

import TelegramBot from 'node-telegram-bot-api';
import fs from 'fs';
import type { AppConfig } from '../config';
import { withAuth } from './bot';
import {
  formatStatus,
  formatHelp,
  formatStart,
  formatVetHistory,
  formatTrackedWallets,
  formatRecentAlerts,
  formatKolList,
  formatWatchedTokens,
  formatCoordHistory,
  formatIdentifyKol,
  escapeMd,
} from './formatters';
import { vettingReportKeyboard } from './keyboards';
import { logger } from '../utils/logger';
import { getStatusCounts, setState } from '../db';
import { isValidSolanaAddress } from '../utils/solana';
import {
  runForWallet,
  runForBatch,
  getVettingHistory,
  getMostRecentVetting,
  getAllVettingsSince,
} from '../vetting/runner';
import { exportSingleTxt, exportBatch } from '../vetting/exporter';
import {
  addWallet,
  addKolWallet,
  removeWallet,
  pauseWallet,
  resumeWallet,
  getAllWallets,
  getKolWallets,
  getWallet,
  getAllSubscribedAddresses,
} from '../tracking/wallets';
import {
  getCoordinationHistory,
  getCoordinationById,
  muteCoordinationAlerts,
} from '../coordination/detector';
import {
  startWatching,
  stopWatching,
  getAllWatched,
} from '../coordination/watcher';
import { identifyKol } from '../coordination/identify';
import { getTokenInfo } from '../metadata/token';
import { syncWebhook } from '../tracking/heliusWebhook';
import { getRecentAlerts, getAlertBySignature } from '../tracking/alerts';
import { appendAlertRow, ensureHeaders, updateNote } from '../journal/sheets';

// /vetbatch input mode (Phase B).
const batchInputState = new Map<number, { startedAt: number }>();
const BATCH_INPUT_TTL_MS = 5 * 60 * 1000;

// "Add note" input mode (Phase C). Keyed by chat id; value identifies which
// alert (= which Sheets row) the next message should attach to.
interface NoteState {
  alertId: number;
  signature: string;
  walletAddress: string;
  sheetsRow: number | null;
  startedAt: number;
}
const noteInputState = new Map<number, NoteState>();
const NOTE_INPUT_TTL_MS = 5 * 60 * 1000;

export function registerCommands(bot: TelegramBot, config: AppConfig): void {
  // ===================================================================
  // /start /help /status /pause /resume /logs   (Phase A)
  // ===================================================================
  bot.onText(
    /^\/start(?:@\w+)?$/,
    withAuth(async (msg) => {
      await bot.sendMessage(msg.chat.id, formatStart(), { parse_mode: 'Markdown' });
    })
  );

  bot.onText(
    /^\/help(?:@\w+)?$/,
    withAuth(async (msg) => {
      await bot.sendMessage(msg.chat.id, formatHelp(), { parse_mode: 'Markdown' });
    })
  );

  bot.onText(
    /^\/status(?:@\w+)?$/,
    withAuth(async (msg) => {
      const counts = getStatusCounts();
      await bot.sendMessage(msg.chat.id, formatStatus(counts, config), {
        parse_mode: 'Markdown',
      });
    })
  );

  bot.onText(
    /^\/pause(?:@\w+)?$/,
    withAuth(async (msg) => {
      setState('alerts_paused', '1');
      await bot.sendMessage(msg.chat.id, '🔕 Alerts paused. Use /resume to re-enable.');
      logger.info('Alerts paused', { by: msg.from?.username });
    })
  );

  bot.onText(
    /^\/resume(?:@\w+)?$/,
    withAuth(async (msg) => {
      setState('alerts_paused', '0');
      await bot.sendMessage(msg.chat.id, '🔔 Alerts resumed.');
      logger.info('Alerts resumed', { by: msg.from?.username });
    })
  );

  bot.onText(
    /^\/logs(?:@\w+)?(?:\s+(\d+))?$/,
    withAuth(async (msg, match) => {
      const n = match && match[1] ? Math.min(100, Math.max(1, parseInt(match[1], 10))) : 20;
      const lines = logger.tail(n);
      if (lines.length === 0) {
        await bot.sendMessage(msg.chat.id, 'No log entries today yet.');
        return;
      }
      const body = lines.join('\n');
      const trimmed = body.length > 3800 ? '…\n' + body.slice(-3800) : body;
      await bot.sendMessage(msg.chat.id, '```\n' + trimmed + '\n```', { parse_mode: 'Markdown' });
    })
  );

  // ===================================================================
  // Phase B vetting commands
  // ===================================================================
  bot.onText(
    /^\/vet(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim();
      if (!address || !isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Usage: `/vet <wallet_address>`', {
          parse_mode: 'Markdown',
        });
        return;
      }
      await runVettingAndReply(bot, msg.chat.id, address, config, false);
    })
  );

  bot.onText(
    /^\/vet(?:@\w+)?\s*$/,
    withAuth(async (msg) => {
      await bot.sendMessage(msg.chat.id, 'Usage: `/vet <wallet_address>`', {
        parse_mode: 'Markdown',
      });
    })
  );

  bot.onText(
    /^\/vetbatch(?:@\w+)?$/,
    withAuth(async (msg) => {
      batchInputState.set(msg.chat.id, { startedAt: Date.now() });
      await bot.sendMessage(
        msg.chat.id,
        'Paste newline-separated wallet addresses (max 20). Reply within 5 minutes, or type /cancel.'
      );
    })
  );

  bot.onText(
    /^\/cancel(?:@\w+)?$/,
    withAuth(async (msg) => {
      const hadBatch = batchInputState.delete(msg.chat.id);
      const hadNote = noteInputState.delete(msg.chat.id);
      await bot.sendMessage(
        msg.chat.id,
        hadBatch || hadNote ? 'Input cancelled.' : 'Nothing to cancel.'
      );
    })
  );

  bot.onText(
    /^\/vethistory(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim();
      if (!address || !isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Usage: `/vethistory <wallet_address>`', {
          parse_mode: 'Markdown',
        });
        return;
      }
      const rows = getVettingHistory(address, 5);
      if (rows.length === 0) {
        await bot.sendMessage(msg.chat.id, 'No vetting history. Run /vet first.');
        return;
      }
      await bot.sendMessage(msg.chat.id, formatVetHistory(address, rows, config), {
        parse_mode: 'Markdown',
      });
    })
  );

  bot.onText(
    /^\/export(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim();
      if (!address || !isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Usage: `/export <wallet_address>`', {
          parse_mode: 'Markdown',
        });
        return;
      }
      await sendSingleExport(bot, msg.chat.id, address, config);
    })
  );

  bot.onText(
    /^\/exportbatch(?:@\w+)?$/,
    withAuth(async (msg) => {
      const since = Date.now() - 24 * 60 * 60 * 1000;
      const rows = getAllVettingsSince(since);
      if (rows.length === 0) {
        await bot.sendMessage(msg.chat.id, 'No vetting results in the last 24h.');
        return;
      }
      const { csvPath, jsonPath } = exportBatch(rows, config.paths.exportsDir);
      await bot.sendDocument(msg.chat.id, csvPath, { caption: `${rows.length} rows (CSV)` });
      await bot.sendDocument(msg.chat.id, jsonPath, { caption: `${rows.length} rows (JSON)` });
    })
  );

  // ===================================================================
  // Phase C — wallet management
  // ===================================================================

  // /addwallet <address> <nickname...>
  bot.onText(
    /^\/addwallet(?:@\w+)?\s+(\S+)\s+(.+)$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim() ?? '';
      const nickname = match?.[2]?.trim() ?? '';
      if (!isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Invalid Solana address.');
        return;
      }
      if (nickname.length === 0 || nickname.length > 64) {
        await bot.sendMessage(msg.chat.id, '⚠️ Nickname must be 1–64 characters.');
        return;
      }

      const existed = getWallet(address);
      addWallet({ address, nickname });

      // Re-sync Helius webhook with the updated subscription list.
      try {
        const subs = getAllSubscribedAddresses();
        await syncWebhook(subs);
      } catch (err) {
        logger.error('syncWebhook failed after /addwallet', { error: (err as Error).message });
        await bot.sendMessage(
          msg.chat.id,
          `⚠️ Wallet saved but webhook sync failed: ${(err as Error).message}\nUse /syncwebhook to retry.`
        );
        return;
      }

      await bot.sendMessage(
        msg.chat.id,
        existed
          ? `🔁 Re-added \`${shortAddr(address)}\` as *${escapeMd(nickname)}*.`
          : `✅ Added \`${shortAddr(address)}\` as *${escapeMd(nickname)}*. Tracking is live.`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '🔬 Vet first', callback_data: `addvet:yes:${address}` },
                { text: '⏭ Skip vetting', callback_data: `addvet:no:${address}` },
              ],
            ],
          },
        }
      );
    })
  );

  bot.onText(
    /^\/addwallet(?:@\w+)?\s*$/,
    withAuth(async (msg) => {
      await bot.sendMessage(msg.chat.id, 'Usage: `/addwallet <address> <nickname>`', {
        parse_mode: 'Markdown',
      });
    })
  );

  // /removewallet <address>
  bot.onText(
    /^\/removewallet(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim() ?? '';
      if (!isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Invalid Solana address.');
        return;
      }
      const existed = getWallet(address);
      if (!existed) {
        await bot.sendMessage(msg.chat.id, 'That wallet is not tracked.');
        return;
      }
      removeWallet(address);

      try {
        await syncWebhook(getAllSubscribedAddresses());
      } catch (err) {
        logger.error('syncWebhook failed after /removewallet', { error: (err as Error).message });
        await bot.sendMessage(
          msg.chat.id,
          `⚠️ Wallet removed locally but webhook sync failed: ${(err as Error).message}`
        );
        return;
      }
      await bot.sendMessage(
        msg.chat.id,
        `🗑 Removed *${escapeMd(existed.nickname)}* (\`${shortAddr(address)}\`).`,
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /wallets
  bot.onText(
    /^\/wallets(?:@\w+)?$/,
    withAuth(async (msg) => {
      const rows = getAllWallets();
      await bot.sendMessage(msg.chat.id, formatTrackedWallets(rows, config.runtime.displayTimezone), {
        parse_mode: 'Markdown',
      });
    })
  );

  // /pausewallet <address>
  bot.onText(
    /^\/pausewallet(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim() ?? '';
      if (!isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Invalid Solana address.');
        return;
      }
      const w = getWallet(address);
      if (!w) {
        await bot.sendMessage(msg.chat.id, 'That wallet is not tracked.');
        return;
      }
      pauseWallet(address);
      await bot.sendMessage(
        msg.chat.id,
        `⏸ Paused alerts for *${escapeMd(w.nickname)}* (\`${shortAddr(address)}\`).`,
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /resumewallet <address>
  bot.onText(
    /^\/resumewallet(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim() ?? '';
      if (!isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Invalid Solana address.');
        return;
      }
      const w = getWallet(address);
      if (!w) {
        await bot.sendMessage(msg.chat.id, 'That wallet is not tracked.');
        return;
      }
      resumeWallet(address);
      await bot.sendMessage(
        msg.chat.id,
        `▶ Resumed alerts for *${escapeMd(w.nickname)}* (\`${shortAddr(address)}\`).`,
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /recent [N]
  bot.onText(
    /^\/recent(?:@\w+)?(?:\s+(\d+))?$/,
    withAuth(async (msg, match) => {
      const n = match && match[1] ? Math.min(50, Math.max(1, parseInt(match[1], 10))) : 10;
      const rows = getRecentAlerts(n);
      const nicks = new Map<string, string>();
      for (const w of getAllWallets()) nicks.set(w.address, w.nickname);
      await bot.sendMessage(
        msg.chat.id,
        formatRecentAlerts(rows, nicks, config.runtime.displayTimezone),
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /syncwebhook  -- force re-registration
  bot.onText(
    /^\/syncwebhook(?:@\w+)?$/,
    withAuth(async (msg) => {
      try {
        const subs = getAllSubscribedAddresses();
        const rec = await syncWebhook(subs);
        await bot.sendMessage(
          msg.chat.id,
          `✅ Webhook synced. id=\`${rec.webhookID}\`, addresses=${rec.accountAddresses.length}.`,
          { parse_mode: 'Markdown' }
        );
      } catch (err) {
        console.error('syncWebhook failed', JSON.stringify(err, null, 2));
        await bot.sendMessage(msg.chat.id, `❌ Sync failed: ${(err as Error).message}`);
      }
    })
  );

  // /sheetstest -- write a marker row + ensure headers
  bot.onText(
    /^\/sheetstest(?:@\w+)?$/,
    withAuth(async (msg) => {
      try {
        const wrote = await ensureHeaders();
        const row = await appendAlertRow({
          timestampIso: new Date().toISOString(),
          walletAddress: 'TEST',
          walletNickname: '/sheetstest marker',
          action: 'BUY',
          tokenName: 'Test Token',
          tokenSymbol: 'TEST',
          tokenAddress: 'TestMint',
          walletSolAmount: 0,
          walletUsdValue: 0,
          tokenPrice: 0,
          marketCap: 0,
          liquidity: 0,
          walletRealizedPnlUsd: null,
          walletHoldTime: null,
          signature: `test-${Date.now()}`,
          dexscreenerLink: '',
          rugcheckLink: '',
          gmgnLink: '',
        });
        await bot.sendMessage(
          msg.chat.id,
          `✅ Sheets OK. ${wrote ? 'Wrote headers. ' : ''}Appended at row ${row ?? '?'}.`
        );
      } catch (err) {
        await bot.sendMessage(msg.chat.id, `❌ Sheets test failed: ${(err as Error).message}`);
      }
    })
  );

  // ===================================================================
  // Phase D — KOL + coordination + watched-token commands
  // ===================================================================

  // /addkol <address> <nickname> [@twitter_or_anything_else]
  bot.onText(
    /^\/addkol(?:@\w+)?\s+(\S+)\s+(.+)$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim() ?? '';
      const rest = match?.[2]?.trim() ?? '';
      if (!isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Invalid Solana address.');
        return;
      }
      // Split rest into nickname + optional twitter handle (last token starting with @).
      const tokens = rest.split(/\s+/);
      let twitterHandle: string | undefined;
      if (tokens.length > 1 && tokens[tokens.length - 1].startsWith('@')) {
        twitterHandle = tokens.pop();
      }
      const nickname = tokens.join(' ').trim();
      if (nickname.length === 0 || nickname.length > 64) {
        await bot.sendMessage(msg.chat.id, '⚠️ Nickname must be 1–64 characters.');
        return;
      }
      addKolWallet({ address, nickname, twitterHandle });
      try {
        await syncWebhook(getAllSubscribedAddresses());
      } catch (err) {
        await bot.sendMessage(
          msg.chat.id,
          `⚠️ KOL saved but webhook sync failed: ${(err as Error).message}\nUse /syncwebhook to retry.`
        );
        return;
      }
      await bot.sendMessage(
        msg.chat.id,
        `✅ Added KOL *${escapeMd(nickname)}*${twitterHandle ? ` (${escapeMd(twitterHandle)})` : ''} \`${shortAddr(address)}\`.`,
        { parse_mode: 'Markdown' }
      );
    })
  );

  bot.onText(
    /^\/addkol(?:@\w+)?\s*$/,
    withAuth(async (msg) => {
      await bot.sendMessage(
        msg.chat.id,
        'Usage: `/addkol <address> <nickname> [@twitter_handle]`',
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /kols
  bot.onText(
    /^\/kols(?:@\w+)?$/,
    withAuth(async (msg) => {
      const rows = getKolWallets();
      await bot.sendMessage(
        msg.chat.id,
        formatKolList(rows, config.runtime.displayTimezone),
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /removekol <address>
  bot.onText(
    /^\/removekol(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim() ?? '';
      if (!isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Invalid Solana address.');
        return;
      }
      const existed = getWallet(address);
      if (!existed) {
        await bot.sendMessage(msg.chat.id, 'That address is not tracked.');
        return;
      }
      if (existed.category !== 'kol') {
        await bot.sendMessage(
          msg.chat.id,
          `That address is tracked as a *trader*, not a KOL. Use /removewallet instead.`,
          { parse_mode: 'Markdown' }
        );
        return;
      }
      removeWallet(address);
      try {
        await syncWebhook(getAllSubscribedAddresses());
      } catch (err) {
        await bot.sendMessage(
          msg.chat.id,
          `⚠️ Removed locally but webhook sync failed: ${(err as Error).message}`
        );
        return;
      }
      await bot.sendMessage(
        msg.chat.id,
        `🗑 Removed KOL *${escapeMd(existed.nickname)}* (\`${shortAddr(address)}\`).`,
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /coordhistory [days]
  bot.onText(
    /^\/coordhistory(?:@\w+)?(?:\s+(\d+))?$/,
    withAuth(async (msg, match) => {
      const days = match && match[1] ? Math.min(90, Math.max(1, parseInt(match[1], 10))) : 7;
      const rows = getCoordinationHistory(days);
      await bot.sendMessage(
        msg.chat.id,
        formatCoordHistory(rows, config.runtime.displayTimezone),
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /watched
  bot.onText(
    /^\/watched(?:@\w+)?$/,
    withAuth(async (msg) => {
      const rows = getAllWatched();
      await bot.sendMessage(
        msg.chat.id,
        formatWatchedTokens(rows, config.runtime.displayTimezone),
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /unwatch <token_address>
  bot.onText(
    /^\/unwatch(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const token = match?.[1]?.trim() ?? '';
      if (!isValidSolanaAddress(token)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Invalid token address.');
        return;
      }
      const removed = stopWatching(token);
      await bot.sendMessage(
        msg.chat.id,
        removed ? `🛑 Unwatched \`${shortAddr(token)}\`.` : 'Token was not on the watch list.',
        { parse_mode: 'Markdown' }
      );
    })
  );

  // /mutecoord [hours]
  bot.onText(
    /^\/mutecoord(?:@\w+)?(?:\s+(\d+))?$/,
    withAuth(async (msg, match) => {
      const hours = match && match[1] ? Math.min(168, Math.max(1, parseInt(match[1], 10))) : config.coordination.muteAlertsHours;
      muteCoordinationAlerts(hours);
      await bot.sendMessage(msg.chat.id, `🔕 Coordination alerts muted for ${hours}h.`);
    })
  );

  // /identifykol <address>
  bot.onText(
    /^\/identifykol(?:@\w+)?\s+(\S+)\s*$/,
    withAuth(async (msg, match) => {
      const address = match?.[1]?.trim() ?? '';
      if (!isValidSolanaAddress(address)) {
        await bot.sendMessage(msg.chat.id, '⚠️ Invalid Solana address.');
        return;
      }
      const progress = await bot.sendMessage(
        msg.chat.id,
        `⏳ Analyzing \`${shortAddr(address)}\` for KOL signals...`,
        { parse_mode: 'Markdown' }
      );
      try {
        const report = await identifyKol(address, config);
        try { await bot.deleteMessage(msg.chat.id, progress.message_id); } catch { /* */ }
        await bot.sendMessage(msg.chat.id, formatIdentifyKol(report), { parse_mode: 'Markdown' });
      } catch (err) {
        await bot.editMessageText(`❌ identifykol failed: ${(err as Error).message}`, {
          chat_id: msg.chat.id,
          message_id: progress.message_id,
        });
      }
    })
  );

  // ===================================================================
  // Multi-message input listener (vetbatch + note flow)
  // ===================================================================
  bot.on('message', async (msg) => {
    if (!msg.text || msg.text.startsWith('/')) return;

    // ---- /vetbatch input ----
    const batch = batchInputState.get(msg.chat.id);
    if (batch) {
      if (Date.now() - batch.startedAt > BATCH_INPUT_TTL_MS) {
        batchInputState.delete(msg.chat.id);
        await bot.sendMessage(msg.chat.id, '⏱ Batch input expired. Run /vetbatch again.');
        return;
      }
      batchInputState.delete(msg.chat.id);
      await handleBatchInput(bot, msg, config);
      return;
    }

    // ---- Add-note input ----
    const note = noteInputState.get(msg.chat.id);
    if (note) {
      if (Date.now() - note.startedAt > NOTE_INPUT_TTL_MS) {
        noteInputState.delete(msg.chat.id);
        await bot.sendMessage(msg.chat.id, '⏱ Note input expired.');
        return;
      }
      noteInputState.delete(msg.chat.id);
      const text = msg.text.trim();
      if (text.length === 0) {
        await bot.sendMessage(msg.chat.id, 'Empty note, nothing saved.');
        return;
      }
      if (note.sheetsRow === null) {
        await bot.sendMessage(
          msg.chat.id,
          '⚠️ The alert is not in Sheets (Sheets append may have failed). Note dropped.'
        );
        return;
      }
      try {
        await updateNote(note.sheetsRow, text);
        await bot.sendMessage(
          msg.chat.id,
          `📝 Note added to row ${note.sheetsRow} (alert ${shortSig(note.signature)}).`
        );
      } catch (err) {
        await bot.sendMessage(
          msg.chat.id,
          `❌ Failed to write note to Sheets: ${(err as Error).message}`
        );
      }
      return;
    }
  });

  // ===================================================================
  // Callback router  (vet:* and alert:* and addvet:*)
  // ===================================================================
  bot.on('callback_query', async (cb) => {
    const data = cb.data ?? '';
    const chatId = cb.message?.chat.id;
    if (!chatId) return;

    if (!config.telegram.authorizedChatIds.includes(chatId)) {
      try { await bot.answerCallbackQuery(cb.id, { text: 'Unauthorized' }); } catch { /* */ }
      return;
    }

    try {
      const parts = data.split(':');
      const scope = parts[0];
      const action = parts[1];
      const arg = parts.slice(2).join(':');

      // ---- vet:* ----
      if (scope === 'vet') {
        if (action === 'export' && arg) {
          await sendSingleExport(bot, chatId, arg, config);
        } else if (action === 'revet' && arg) {
          await bot.answerCallbackQuery(cb.id, { text: 'Re-vetting (force refresh)...' });
          await runVettingAndReply(bot, chatId, arg, config, true);
          return;
        } else if (action === 'hist' && arg) {
          const rows = getVettingHistory(arg, 5);
          if (rows.length === 0) {
            await bot.sendMessage(chatId, 'No history yet.');
          } else {
            await bot.sendMessage(chatId, formatVetHistory(arg, rows, config), {
              parse_mode: 'Markdown',
            });
          }
        } else if (action === 'add' && arg) {
          // Convenience: add wallet straight from a vetting report.
          if (!isValidSolanaAddress(arg)) {
            await bot.sendMessage(chatId, '⚠️ Invalid address in callback.');
          } else if (getWallet(arg)) {
            await bot.sendMessage(chatId, 'Already tracked.');
          } else {
            // Use a short generic nickname; user can rename later.
            addWallet({ address: arg, nickname: `Wallet-${arg.slice(0, 4)}` });
            try {
              await syncWebhook(getAllSubscribedAddresses());
              await bot.sendMessage(
                chatId,
                `✅ Added \`${shortAddr(arg)}\` to tracking. Use /wallets to rename.`,
                { parse_mode: 'Markdown' }
              );
            } catch (err) {
              await bot.sendMessage(
                chatId,
                `⚠️ Added but webhook sync failed: ${(err as Error).message}`
              );
            }
          }
        }
      }

      // ---- alert:* ----
      else if (scope === 'alert') {
        if (action === 'mute' && arg) {
          const w = getWallet(arg);
          if (!w) {
            await bot.sendMessage(chatId, 'Wallet not tracked.');
          } else {
            pauseWallet(arg);
            await bot.sendMessage(
              chatId,
              `🔕 Muted *${escapeMd(w.nickname)}* (\`${shortAddr(arg)}\`). Use /resumewallet to unmute.`,
              { parse_mode: 'Markdown' }
            );
          }
        } else if (action === 'note' && arg) {
          // arg = signature
          const alert = getAlertBySignature(arg);
          if (!alert) {
            await bot.sendMessage(chatId, "Couldn't find that alert.");
          } else {
            noteInputState.set(chatId, {
              alertId: alert.id,
              signature: arg,
              walletAddress: alert.wallet_address,
              sheetsRow: alert.sheets_row,
              startedAt: Date.now(),
            });
            await bot.sendMessage(
              chatId,
              `📝 Reply within 5 minutes with the note text. /cancel to abort.`
            );
          }
        }
      }

      // ---- coord:* (coordination alert buttons) ----
      else if (scope === 'coord') {
        if (action === 'watch') {
          // arg format: '<tokenAddress>:<alertId>'
          const [tokenAddress, alertIdStr] = arg.split(':');
          if (!isValidSolanaAddress(tokenAddress)) {
            await bot.sendMessage(chatId, '⚠️ Bad token address in callback.');
          } else {
            const alertId = Number(alertIdStr);
            const alert = Number.isFinite(alertId) ? getCoordinationById(alertId) : null;
            let initialMc: number | null = null;
            let symbol: string | null = alert?.token_symbol ?? null;
            try {
              const info = await getTokenInfo(tokenAddress);
              initialMc = info.marketCapUsd;
              symbol = symbol ?? info.symbol;
            } catch { /* */ }
            startWatching({
              tokenAddress,
              tokenSymbol: symbol,
              alertId: Number.isFinite(alertId) ? alertId : null,
              watchDurationHours: config.coordination.watchDurationHours,
              initialMarketCap: initialMc,
            });
            await bot.sendMessage(
              chatId,
              `👀 Watching ${symbol ? `$${symbol}` : `\`${shortAddr(tokenAddress)}\``} for ${config.coordination.watchDurationHours}h.`,
              { parse_mode: 'Markdown' }
            );
          }
        } else if (action === 'mute') {
          muteCoordinationAlerts(config.coordination.muteAlertsHours);
          await bot.sendMessage(
            chatId,
            `🔕 Coordination alerts muted for ${config.coordination.muteAlertsHours}h.`
          );
        }
      }

      // ---- addvet:* (post-add "vet first?" prompt) ----
      else if (scope === 'addvet') {
        if (action === 'yes' && arg) {
          await bot.answerCallbackQuery(cb.id, { text: 'Vetting...' });
          await runVettingAndReply(bot, chatId, arg, config, false);
          return;
        } else if (action === 'no') {
          await bot.sendMessage(chatId, 'Skipped vetting. Alerts are live.');
        }
      }

      try { await bot.answerCallbackQuery(cb.id); } catch { /* */ }
    } catch (err) {
      logger.error('callback handler failed', { data, error: (err as Error).message });
      try { await bot.answerCallbackQuery(cb.id, { text: '❌ Error' }); } catch { /* */ }
    }
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function shortAddr(s: string): string {
  return s.length > 10 ? `${s.slice(0, 4)}...${s.slice(-4)}` : s;
}
function shortSig(s: string): string {
  return s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
}

async function runVettingAndReply(
  bot: TelegramBot,
  chatId: number,
  walletAddress: string,
  config: AppConfig,
  forceRefresh: boolean
): Promise<void> {
  let progressMsgId: number | null = null;
  let lastSent = '';
  let lastSentAt = 0;

  const setProgress = async (text: string) => {
    const now = Date.now();
    if (text === lastSent) return;
    if (now - lastSentAt < 1500 && progressMsgId !== null) return;
    lastSent = text;
    lastSentAt = now;
    try {
      if (progressMsgId === null) {
        const m = await bot.sendMessage(chatId, text);
        progressMsgId = m.message_id;
      } else {
        await bot.editMessageText(text, { chat_id: chatId, message_id: progressMsgId });
      }
    } catch { /* */ }
  };

  await setProgress(`⏳ Vetting \`${shortAddr(walletAddress)}\`...`);

  try {
    const report = await runForWallet(walletAddress, {
      config,
      forceRefresh,
      onProgress: (p) => {
        const msg =
          p.step === 'fetch'
            ? `⏳ Fetching transactions${p.fetched ? ` (${p.fetched})` : ''}...`
            : p.step === 'classify' ? '⏳ Classifying swaps...'
            : p.step === 'pnl' ? '⏳ Computing PnL...'
            : p.step === 'funding' ? '⏳ Tracing funding source...'
            : p.step === 'sniper' ? '⏳ Detecting sniper buys...'
            : p.step === 'report' ? '⏳ Building report...'
            : p.step === 'persist' ? '⏳ Saving result...'
            : '✅ Done';
        void setProgress(msg);
      },
    });
    if (progressMsgId !== null) {
      try { await bot.deleteMessage(chatId, progressMsgId); } catch { /* */ }
    }
    await bot.sendMessage(chatId, report.text, {
      parse_mode: 'Markdown',
      reply_markup: vettingReportKeyboard(walletAddress),
    });
  } catch (err) {
    const m = (err as Error).message;
    logger.error('Vetting failed', { wallet: walletAddress, error: m });
    if (progressMsgId !== null) {
      try {
        await bot.editMessageText(`❌ Vetting failed: ${m}`, {
          chat_id: chatId,
          message_id: progressMsgId,
        });
      } catch {
        await bot.sendMessage(chatId, `❌ Vetting failed: ${m}`);
      }
    } else {
      await bot.sendMessage(chatId, `❌ Vetting failed: ${m}`);
    }
  }
}

async function handleBatchInput(
  bot: TelegramBot,
  msg: TelegramBot.Message,
  config: AppConfig
): Promise<void> {
  const lines = (msg.text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const valid = lines.filter((l) => isValidSolanaAddress(l));
  const invalid = lines.filter((l) => !isValidSolanaAddress(l));

  if (valid.length === 0) {
    await bot.sendMessage(msg.chat.id, 'No valid addresses found.');
    return;
  }
  if (valid.length > 20) {
    await bot.sendMessage(msg.chat.id, '⚠️ Max 20 wallets per batch.');
    return;
  }
  if (invalid.length > 0) {
    await bot.sendMessage(msg.chat.id, `Skipping ${invalid.length} invalid line(s). Continuing with ${valid.length}...`);
  } else {
    await bot.sendMessage(msg.chat.id, `Vetting ${valid.length} wallet(s)...`);
  }
  const startedTs = Date.now();
  let lastUpdate = 0;
  const { reports, failures } = await runForBatch(valid, {
    config,
    onWallet: async (p) => {
      const now = Date.now();
      if (now - lastUpdate < 4000 && p.current !== p.total) return;
      lastUpdate = now;
      await bot.sendMessage(
        msg.chat.id,
        `Vetting ${p.current} of ${p.total}: ${p.walletAddress.slice(0, 6)}…${p.error ? ' — failed: ' + p.error : ''}`
      );
    },
  });
  for (const r of reports) {
    await bot.sendMessage(
      msg.chat.id,
      `${r.verdict === 'PASS' ? '✅' : '❌'} ${shortAddr(r.walletAddress)} — ${r.criteriaMet}/${r.criteriaTotal}`
    );
  }
  if (failures.length > 0) {
    await bot.sendMessage(
      msg.chat.id,
      `${failures.length} failure(s):\n` + failures.map((f) => `• ${f.wallet.slice(0, 8)}… — ${f.error}`).join('\n')
    );
  }
  const elapsed = Math.round((Date.now() - startedTs) / 1000);
  await bot.sendMessage(
    msg.chat.id,
    `Batch complete in ${elapsed}s. ${reports.length} reports, ${failures.length} failures.`
  );
}

async function sendSingleExport(
  bot: TelegramBot,
  chatId: number,
  address: string,
  config: AppConfig
): Promise<void> {
  const row = getMostRecentVetting(address);
  if (!row) {
    await bot.sendMessage(chatId, 'No vetting result for that wallet. Run /vet first.');
    return;
  }
  let extra: {
    plain?: string;
    perToken?: unknown[];
    biggestWin?: unknown;
    biggestLoss?: unknown;
    notes?: string[];
    pricingGaps?: number;
  } = {};
  if (row.raw_report_json) {
    try { extra = JSON.parse(row.raw_report_json); } catch { /* */ }
  }
  const filepath = exportSingleTxt(
    {
      walletAddress: row.wallet_address,
      runAt: row.run_at,
      lookbackDays: config.vetting.lookbackDays,
      verdict: row.verdict,
      criteriaMet: row.criteria_met,
      criteriaTotal: row.criteria_total,
      realizedPnlUsd: row.realized_pnl_usd,
      winRate: row.win_rate,
      totalTrades: row.total_trades ?? 0,
      uniqueTokens: row.unique_tokens ?? 0,
      avgHoldMinutes: row.avg_hold_minutes,
      fundingSource: row.funding_source ?? 'unknown',
      sniperBuyPct: row.sniper_buy_pct,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      perToken: (extra.perToken as any) ?? [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      biggestWin: (extra.biggestWin as any) ?? null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      biggestLoss: (extra.biggestLoss as any) ?? null,
      pricingGaps: extra.pricingGaps ?? 0,
      notes: extra.notes ?? [],
      plain: extra.plain ?? '(no plain text snapshot stored)',
      text: '```\n' + (extra.plain ?? '') + '\n```',
    },
    config.paths.exportsDir
  );
  if (!fs.existsSync(filepath)) {
    await bot.sendMessage(chatId, '❌ Export file missing.');
    return;
  }
  await bot.sendDocument(chatId, filepath, {
    caption: `Vetting report for ${shortAddr(address)}`,
  });
}
