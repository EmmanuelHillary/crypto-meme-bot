/* eslint-disable no-console */
/**
 * test-webhook.js — post a synthetic Helius enhanced-tx payload to the
 * local webhook endpoint to exercise parsing + dispatch without waiting
 * for a real on-chain event.
 *
 * Usage:
 *   node scripts/test-webhook.js <wallet_address> [buy|sell]
 *
 *   wallet_address  Must already be in tracked_wallets (run /addwallet
 *                    first), otherwise the parser will ignore the payload.
 *   buy|sell        Defaults to 'buy'.
 *
 * The signature is randomized each invocation so the dedup table doesn't
 * reject the second call.
 */

require('dotenv').config();
const axios = require('axios').default;

const TOKEN_MINT = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'; // WIF (real meme coin mint)

async function main() {
  const wallet = process.argv[2];
  const side = (process.argv[3] || 'buy').toLowerCase();
  if (!wallet) {
    console.error('Usage: node scripts/test-webhook.js <wallet_address> [buy|sell]');
    process.exit(2);
  }
  if (!['buy', 'sell'].includes(side)) {
    console.error('side must be "buy" or "sell"');
    process.exit(2);
  }

  const port = process.env.WEBHOOK_PORT || '3000';
  const path = process.env.WEBHOOK_PATH || '/helius-webhook';
  const secret = process.env.HELIUS_WEBHOOK_SECRET;
  if (!secret) {
    console.error('HELIUS_WEBHOOK_SECRET not set in .env');
    process.exit(2);
  }
  const url = `http://localhost:${port}${path}`;

  // Random signature so the bot doesn't dedup against a prior test run.
  const signature = `TEST_${Math.random().toString(36).slice(2)}_${Date.now()}`;
  const slot = 250_000_000;
  const timestamp = Math.floor(Date.now() / 1000) - 12;

  // Numbers chosen to match real-looking WIF activity at ~$1.50/token.
  const solLamports = 2_500_000_000;   // 2.5 SOL
  const tokenAmount = '275000000';     // raw amount (6 decimals)
  const decimals = 6;

  // The shape below mirrors the events.swap path Helius emits for Jupiter
  // routes — the most reliable detection path.
  const buy = side === 'buy';
  const payload = [{
    signature,
    slot,
    timestamp,
    type: 'SWAP',
    source: 'JUPITER',
    fee: 5000,
    feePayer: wallet,
    description: `${wallet} ${buy ? 'swapped 2.5 SOL for 275 WIF' : 'swapped 275 WIF for 2.5 SOL'}`,
    transactionError: null,
    events: {
      swap: {
        ...(buy ? {
          nativeInput:  { account: wallet, amount: String(solLamports) },
          tokenOutputs: [{
            userAccount: wallet,
            tokenAccount: 'TestATA',
            mint: TOKEN_MINT,
            rawTokenAmount: { tokenAmount, decimals },
          }],
          tokenInputs: [],
          nativeOutput: null,
        } : {
          nativeOutput: { account: wallet, amount: String(solLamports) },
          tokenInputs: [{
            userAccount: wallet,
            tokenAccount: 'TestATA',
            mint: TOKEN_MINT,
            rawTokenAmount: { tokenAmount, decimals },
          }],
          tokenOutputs: [],
          nativeInput: null,
        }),
      },
    },
    tokenTransfers: [],
    nativeTransfers: [],
    accountData: [{
      account: wallet,
      nativeBalanceChange: buy ? -(solLamports + 5000) : (solLamports - 5000),
      tokenBalanceChanges: [{
        userAccount: wallet,
        tokenAccount: 'TestATA',
        mint: TOKEN_MINT,
        rawTokenAmount: { tokenAmount: (buy ? '' : '-') + tokenAmount, decimals },
      }],
    }],
  }];

  console.log(`→ POST ${url}`);
  console.log(`  wallet: ${wallet}`);
  console.log(`  side  : ${side.toUpperCase()}`);
  console.log(`  sig   : ${signature}`);

  try {
    const res = await axios.post(url, payload, {
      headers: {
        'content-type': 'application/json',
        authorization: secret,
      },
      timeout: 10_000,
    });
    console.log(`✅ ${res.status} ${JSON.stringify(res.data)}`);
    console.log('Check Telegram for the alert (or the bot log for dispatch info).');
  } catch (err) {
    if (err.response) {
      console.error(`❌ ${err.response.status}`, err.response.data);
    } else {
      console.error('❌', err.message);
    }
    process.exit(1);
  }
}

main();
