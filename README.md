# Solana Wallet Tracker & Vetting Bot

A Telegram-driven Node.js bot that vets Solana wallets, tracks approved ones via Helius webhooks, alerts on every buy/sell, and journals trades to Google Sheets. **No automated execution** — Phase 1 is data gathering while you trade manually via BonkBot or Phantom.

---

## Phase status

| Phase | Scope | Status |
|---|---|---|
| **A** | Foundation: scaffold, config, SQLite, logger, Telegram skeleton, Express receiver, connectivity tests | ✅ done |
| **B** | Vetting engine: `/vet`, `/vetbatch`, `/vethistory`, `/export`, `/exportbatch` | ✅ done |
| **C** | Tracking + alerts: `/addwallet`, `/removewallet`, `/wallets`, `/pause(wallet)`, webhook dispatch, Sheets journaling, add-note flow, 6h webhook health monitor | ✅ done |
| **D** | KOL coordination detection: `/addkol`, `/identifykol`, coordination engine, `/coordhistory`, watched tokens, KOL exit + escalation + MC threshold alerts, Coordination Sheets tab | ✅ done |

---

## Prerequisites

- **Node.js** ≥ 20 LTS
- **Helius account** (free tier OK for dev). Need: API key + a webhook secret you choose.
- **Telegram account**: create a bot via [@BotFather](https://t.me/BotFather), grab the token, then DM [@userinfobot](https://t.me/userinfobot) to get your numeric chat ID.
- **Google Cloud project** with Sheets API enabled + a service account JSON key.
- **Birdeye API key** (optional — used in Phase B for token metadata + historical SOL prices).
- **ngrok** (for local dev — Helius needs to reach your machine over HTTPS).

---

## Setup

```bash
git clone <your-repo> solana-wallet-bot
cd solana-wallet-bot
npm install

cp .env.example .env
# Edit .env and fill in every required value (see comments in the file).

# Drop your Google service account JSON at the path you configured
# (default: ./service-account.json). Make sure it's gitignored.
```

### Verify connectivity before booting the main bot

```bash
npm run test:sheets    # auths + appends a "TEST" row to your sheet
npm run test:helius    # checks RPC + lists webhooks
```

Both should print `✅ ... OK.` Fix any errors before continuing.

### Run

```bash
npm run dev            # ts-node-dev with hot reload (recommended for dev)
# or
npm run build && npm start
```

You should see:

```
[INFO] Booting Solana wallet bot
[INFO] SQLite initialized
[INFO] Webhook server listening { port: 3000, path: '/helius-webhook' }
[INFO] Telegram bot started (long polling)
```

Open Telegram, message your bot `/status`. You should get a status card showing 0 wallets, 0 alerts, Phase A.

---

## Google Cloud / Sheets service account walkthrough

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → create a project (or pick an existing one).
2. Enable the **Google Sheets API** for the project (APIs & Services → Library).
3. APIs & Services → **Credentials** → *Create credentials* → *Service account*. Give it any name; no roles needed.
4. Open the new service account → **Keys** tab → *Add key* → *JSON*. Download. Save as `service-account.json` in the project root (or wherever `GOOGLE_SERVICE_ACCOUNT_PATH` points).
5. Open the JSON file, copy `client_email` (looks like `xxxxx@yyyyy.iam.gserviceaccount.com`).
6. Open your target Google Sheet → **Share** → paste that email as an **Editor**. Untick "Notify people".
7. Copy the spreadsheet ID from the URL (the part between `/d/` and `/edit`) into `GOOGLE_SHEETS_ID`.
8. Create a tab named `Trades` (or whatever you set `GOOGLE_SHEETS_TAB` to). Paste the journal headers in row 1 (see "Journal schema" below).

### Production (Railway, Fly, etc.) — base64 the service account into an env var

Hosts that don't have persistent disk can't read `service-account.json`. Use `GOOGLE_SERVICE_ACCOUNT_B64` instead:

```
# Linux
base64 -w 0 service-account.json
# macOS
base64 -i service-account.json
# PowerShell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("service-account.json"))
```

Paste the resulting single-line string into the `GOOGLE_SERVICE_ACCOUNT_B64` env var in your host's dashboard. When the bot starts it prefers the env var over a file on disk, so you don't have to remove the file in local dev. `npm run test:sheets` honours the same priority and will tell you which source it loaded from.

---

## Helius webhook setup (local dev with ngrok)

For local development you need Helius to be able to POST into your machine over HTTPS. Use ngrok.

1. **Start ngrok**: in a second terminal, run `ngrok http 3000`. Copy the `https://xxxx.ngrok-free.app` URL.
2. **Set the URL in `.env`**:
   ```
   HELIUS_WEBHOOK_URL=https://xxxx.ngrok-free.app/helius-webhook
   HELIUS_WEBHOOK_SECRET=pick-any-strong-random-string
   ```
3. **Restart the bot.** On boot it logs `Helius webhook synced on boot` if any wallets are already tracked, or `No tracked wallets — skipping webhook sync on boot` otherwise.
4. **Add a wallet via Telegram**: `/addwallet <address> <nickname>`. The bot creates (or updates) the Helius webhook with the new address list. You can verify with `/syncwebhook` (forces a re-register and reports the webhook id + count).
5. **Test without waiting for a real swap**: `npm run test:webhook -- <wallet_address> [buy|sell]` posts a synthetic enhanced-tx payload to your local endpoint with the correct `Authorization` header. You should immediately get the Telegram alert.

Each ngrok session gives you a new URL — when ngrok restarts, update `HELIUS_WEBHOOK_URL`, restart the bot, and run `/syncwebhook` so Helius knows about the new URL. (Or use ngrok's paid static-domain feature to avoid this dance.)

---

## VPS deployment (preview — fully fleshed out in Phase D)

Outline:

- Provision an Ubuntu 22.04 box with at least 1 GB RAM.
- Install Node 20 LTS, nginx, certbot.
- Clone the repo, `npm ci`, copy `.env` and `service-account.json`.
- `npm run build`.
- `npm install -g pm2`, then `pm2 start dist/index.js --name wallet-bot --time`.
- `pm2 save && pm2 startup` to survive reboots.
- nginx reverse proxy: terminate TLS via certbot, forward `/helius-webhook` to `localhost:3000`.
- Update `HELIUS_WEBHOOK_URL` to the production HTTPS URL and run `/syncwebhook` from Telegram.

A full nginx config + Let's Encrypt walkthrough lands in Phase D.

---

## Repository structure

```
solana-wallet-bot/
├── src/
│   ├── index.ts                  # boot
│   ├── config.ts                 # .env + JSON loader, validation
│   ├── db.ts                     # SQLite + migrations + helpers
│   ├── telegram/                 # bot.ts, commands.ts, formatters.ts, keyboards.ts
│   ├── webhook/                  # server.ts, signature.ts, parser.ts
│   ├── vetting/                  # runner, fetcher, activity, pnl, funding, sniper, report, exporter
│   ├── tracking/                 # wallets.ts, heliusWebhook.ts, alerts.ts
│   ├── coordination/             # detector.ts, watcher.ts, identify.ts  (Phase D)
│   ├── metadata/                 # price.ts, token.ts
│   ├── journal/                  # sheets.ts
│   └── utils/                    # logger, retry, rateLimiter, helius, solana, swapDetector, stablecoins
├── scripts/
│   ├── test-sheets.js            # Sheets connectivity check
│   ├── test-helius.js            # Helius RPC + webhook list check
│   ├── test-webhook.js           # post a synthetic enhanced-tx (swap or receipt)
│   ├── test-mc-threshold.ts      # `npm run test:mc` — smoke-test 2x/5x/10x pings (Phase D)
│   ├── vet-cli.ts                # `npm run vet -- <wallet> [--debug] [--force]`
│   └── identifykol-cli.ts        # `npm run identifykol -- <wallet>`
├── config/
│   ├── vetting-config.json
│   ├── cex-addresses.json
│   ├── wallets.json
│   ├── coordination-config.json   (Phase D)
│   └── ignored-tokens.json        (Phase D — airdrops to exclude from receipts)
├── data/                         # bot.db, tx-cache/, exports/  (gitignored)
├── logs/                         # bot-YYYY-MM-DD.log           (gitignored)
├── .env.example
├── tsconfig.json
└── package.json
```

---

## Telegram commands

**General**
- `/start` — welcome
- `/help` — full command list
- `/status` — tracked wallets, alerts today/week, last alert, paused state
- `/logs [N]` — last N log lines (default 20, max 100)

**Vetting (Phase B)**
- `/vet <wallet>` — full vetting report
- `/vetbatch` — paste up to 20 addresses to vet sequentially
- `/vethistory <wallet>` — last 5 vetting runs
- `/export <wallet>` — most recent report as .txt with JSON appendix
- `/exportbatch` — last 24h of vetting runs as CSV + JSON

**Tracking & alerts (Phase C)**
- `/addwallet <address> <nickname>` — add to tracking, auto-syncs Helius webhook, offers "Vet first?"
- `/removewallet <address>` — stop tracking and re-sync webhook
- `/wallets` — list tracked wallets with active/paused status
- `/pausewallet <address>` — mute alerts for one wallet (no re-sync; faster than removing)
- `/resumewallet <address>` — unmute
- `/recent [N]` — last N alerts (default 10)
- `/pause` / `/resume` — silence/unsilence ALL alerts
- `/syncwebhook` — force re-register the Helius webhook
- `/sheetstest` — append a marker row + ensure headers exist

Each alert carries inline buttons: 📈 DexScreener, 🔍 Rugcheck, 👤 GMGN, 🔕 Mute wallet, 📝 Add note. Tap "Add note" then send your text within 5 minutes to attach it to the alert's Sheets row.

**KOL coordination (Phase D)**
- `/addkol <address> <nickname> [@twitter]` — track a KOL wallet (category=kol). KOLs trigger receipt + coordination alerts, NOT buy alerts.
- `/kols` — list KOL wallets with twitter handle + last-active time.
- `/removekol <address>` — remove a KOL.
- `/identifykol <address>` — analyze a wallet's last 30 days and report its "didn't-buy" rate. Verdict bands: `>60%` = likely KOL, `30–60%` = suspicious, `<30%` = trader.
- `/coordhistory [days]` — last N days of coordination alerts (default 7).
- `/watched` — currently watched tokens with time remaining + peak MC.
- `/unwatch <token>` — manually stop watching a token.
- `/mutecoord [hours]` — silence coordination alerts for N hours (default 24).

Each coordination alert carries: 📈 DexScreener, 🔍 Rugcheck, 🗺 Bubblemaps, 👀 Watch Token (48h follow-on), 🔕 Mute Coordination Alerts (24h). Watching a token surfaces three additional alert types: KOL exits, coordination escalations (more KOLs receiving), and MC threshold alerts (2x / 5x / 10x by default).

---

## Journal schema (sheet headers — paste in row 1)

```
Timestamp | Wallet Address | Wallet Nickname | Action | Token Name | Token Symbol | Token Address | Wallet SOL Amount | Wallet USD Value | Token Price | Market Cap | Liquidity | Wallet Realized PnL USD | Wallet Hold Time | Transaction Signature | DexScreener Link | Rugcheck Link | GMGN Link | My Entry Price | My Buy Amount SOL | My Exit Price | My Exit Time | My PnL SOL | My PnL % | Notes | Outcome
```

Bot fills columns up through `GMGN Link`. Everything from `My Entry Price` onward is for you to fill in manually after each trade.

---

## Configuration files

### `config/vetting-config.json`

Tweak vetting thresholds without touching code:

- `lookbackDays` (30): how many days of history to analyze
- `thresholds.minRealizedPnlUsd` (10000), `minWinRate` (0.5), `minTradesPerMonth` (20), etc.
- `verdict.passIfCriteriaMetAtLeast` (6) / `criteriaTotal` (7): pass threshold

### `config/cex-addresses.json`

Seed list of known CEX hot wallets. Add more as you encounter them — the funding-trace check uses this to identify "Funded by Binance" etc.

### `config/wallets.json`

Optional seed list of wallets to track (read on first boot if `tracked_wallets` table is empty). Phase C reads this; Phase A creates the file empty.

---

## Troubleshooting

**Bot won't start: "Missing required environment variable: ..."**
Re-check `.env` against `.env.example`. Every variable without a default value is required. Restart after editing.

**`/status` returns "Unauthorized"**
Your chat ID isn't in `TELEGRAM_AUTHORIZED_CHAT_IDS`. DM @userinfobot in Telegram to find it, add it (comma-separated), restart.

**Sheets test: "The caller does not have permission"**
Open the sheet → Share → add the service account email (`client_email` in your JSON) as Editor.

**Sheets test: "Unable to parse range"**
The tab named in `GOOGLE_SHEETS_TAB` doesn't exist in the workbook. Create it.

**Helius test: 401 / 403**
Bad `HELIUS_API_KEY`. Regenerate from the Helius dashboard.

**Webhook receives but logs say "invalid signature"**
The `Authorization` header Helius is sending doesn't match `HELIUS_WEBHOOK_SECRET` in `.env`. Re-create the webhook with the correct `authHeader` value.

**`bot.db` locked errors**
Only run one instance of the bot at a time. WAL mode allows concurrent reads but only one writer.

**Helius webhook posts arrive but no alert fires**
Three likely causes: (1) the wallet isn't in `tracked_wallets` — check `/wallets`. (2) `Authorization` header doesn't match `HELIUS_WEBHOOK_SECRET` — re-create the webhook (or run `/syncwebhook`) and confirm the secret matches. (3) the transaction is dust or a stablecoin park — these are intentionally filtered. Run with `LOG_LEVEL=debug` and look for `alert: ...` log lines to see which filter dropped it.

**ngrok URL changed but Helius is still posting to the old one**
Update `HELIUS_WEBHOOK_URL` in `.env`, restart the bot, and run `/syncwebhook` so Helius gets the new URL. The bot looks up its webhook by stored id first, then by URL — both have to match for the auto-recovery to work.

**Coordination smoke test (Phase D)**

To verify the coordination detector end-to-end without waiting for a real on-chain shill:

```bash
# 1. Seed three KOL wallets
/addkol 7xKw...AAAA techfren @techfren
/addkol 7xKw...BBBB memetrader @memetrader
/addkol 7xKw...CCCC degenking @degenking

# 2. Fire 3 synthetic receipts of the SAME random mint from terminal
MINT=$(node -e "console.log(Math.random().toString(36).slice(2)+Math.random().toString(36).slice(2)+'x')")
node scripts/test-webhook.js 7xKw...AAAA receipt "$MINT" DevSrcWallet
node scripts/test-webhook.js 7xKw...BBBB receipt "$MINT" DevSrcWallet
node scripts/test-webhook.js 7xKw...CCCC receipt "$MINT" DevSrcWallet

# 3. Bot should fire one coordination alert in Telegram within 1–2s of
#    the third receipt.
```

If the alert doesn't fire, check `coordination_alerts` table contents:

```bash
sqlite3 data/bot.db 'SELECT id, token_address, wallet_count, fired_at FROM coordination_alerts;'
```

Also confirm the KOLs have `last_active_at` set (the freshness filter requires it):

```bash
sqlite3 data/bot.db "SELECT nickname, category, datetime(last_active_at/1000,'unixepoch') FROM tracked_wallets WHERE category='kol';"
```

**Market-cap threshold smoke test (Phase D)**

To verify the `🚀 2x / 5x / 10x` watched-token pings without waiting for a token
to actually pump. The script seeds a watched row whose `initial_market_cap` is
set to `liveMarketCap / desiredMultiplier`, so one poll trips every threshold at
or below that multiplier.

```bash
# Fire all three tiers (2x, 5x, 10x) now, against WIF's live MC. Boots a
# send-only Telegram client, so it's safe to run while `npm run dev` is up.
npm run test:mc

# A specific token, and a multiplier that only trips 2x and 5x:
npm run test:mc -- <token_mint> 6

# Don't fire from the script — just seed the row and let the running bot's
# poller fire within mcPollIntervalMinutes (default 5). Lower that value in
# config/coordination-config.json for a faster loop.
npm run test:mc -- <token_mint> 12 --seed-only

# Leave the seeded watched_tokens row in place afterwards (default removes it):
npm run test:mc -- <token_mint> 12 --keep
```

Re-running the immediate test should produce **no** new pings — the tiers are
deduped via the row's `thresholds_hit` JSON. Inspect it directly:

```bash
sqlite3 data/bot.db "SELECT token_symbol, initial_market_cap, highest_mc_seen, thresholds_hit FROM watched_tokens;"
```

If you get `No usable market cap…`, the chosen mint has no MC from
Birdeye/Jupiter — pick a liquid token (the default WIF works).

**Coordination tab missing in Google Sheets**

The bot auto-creates a tab called `Coordination` on the first coordination alert. If you don't see it, check the bot log for `Created Sheets tab { tab: 'Coordination' }` or run `/sheetstest` to force a permission check. Service account must be an Editor on the workbook.

---

## Security notes

- `.env` and `service-account.json` are gitignored. **Never commit secrets.**
- The bot validates the Helius webhook signature on every POST — invalid requests get a 401 and are logged.
- Telegram commands run an authorization check before any work.
- Wallet addresses will be base58-validated before any RPC call (Phase B).

---

## Notes on Solana quirks (because this is the first Solana project for many devs)

- **Lamports vs SOL**: 1 SOL = 1,000,000,000 lamports. RPC always returns lamports for native balances. Convert at the edge.
- **Slot vs blockTime**: a *slot* is Solana's clock tick (~400 ms). *blockTime* is the unix timestamp of when that slot was confirmed, and it's `null` for very recent slots (race condition). Cache the slot, but display the blockTime when it's available.
- **Token Program vs Token-2022**: most meme coins use the legacy Token Program, but newer ones use Token-2022. Helius's enhanced parser normalizes both, so you don't usually need to care — but if a parser ever returns "unknown swap", suspect a Token-2022 mint with transfer hooks.
- **Multi-leg swaps**: Jupiter often routes through 2–4 hops. The wallet's *net* SOL change across the whole transaction is what matters for PnL — not the per-hop deltas.
- **Failed transactions**: Helius still sends them to the webhook. Check `meta.err === null` before treating a swap as real.
