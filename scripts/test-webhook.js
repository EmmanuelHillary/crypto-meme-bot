/* eslint-disable no-console */
/**
 * test-webhook.js — post a synthetic Helius enhanced-tx payload to the
 * local webhook endpoint to exercise parsing + dispatch without waiting
 * for a real on-chain event.
 *
 * Usage:
 *   node scripts/test-webhook.js <wallet_address> [buy|sell|receipt] [token_mint] [source_address]
 *
 *   wallet_address  Must already be in tracked_wallets.
 *   buy|sell        Defaults to 'buy'. Fires a swap.
 *   receipt         Phase D — fires a "didn't-buy" SPL token receipt
 *                    against the given wallet from the given source.
 *   token_mint      Optional. Defaults to WIF for swaps, a random mint
 *                    for receipts (random helps simulate fresh shills).
 *   source_address  Receipt mode only. Defaults to a generic test source.
 *
 * The signature is randomized each invocation so the dedup tables don't
 * reject the second call.
 *
 * To simulate KOL coordination, run this in a loop against 3+ KOL wallets
 * with the SAME token_mint within `coordination.windowHours` (default 4h).
 *
 * Example coordination smoke test:
 *
 *   M=$(node -e 'console.log(Math.random().toString(36).slice(2)+"x"+Date.now())')
 *   for w in W1 W2 W3; do
 *     node scripts/test-webhook.js "$w" receipt "$M" SourceDevWallet
 *   done
 */

require('dotenv').config();
const axios = require('axios').default;

const DEFAULT_TOKEN_MINT = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'; // WIF
const DEFAULT_RECEIPT_SOURCE = 'DevTestSrcAddrXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX'.slice(0, 44);

function randomMint() {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let s = '';
  for (let i = 0; i < 43; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

async function main() {
  const wallet = process.argv[2];
  const mode = (process.argv[3] || 'buy').toLowerCase();
  const tokenMintArg = process.argv[4];
  const sourceAddr = process.argv[5] || DEFAULT_RECEIPT_SOURCE;
  if (!wallet) {
    console.error(
      'Usage: node scripts/test-webhook.js <wallet> [buy|sell|receipt] [token_mint] [source]'
    );
    process.exit(2);
  }
  if (!['buy', 'sell', 'receipt'].includes(mode)) {
    console.error('mode must be buy | sell | receipt');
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

  const signature = `TEST_${mode}_${Math.random().toString(36).slice(2)}_${Date.now()}`;
  const slot = 250_000_000;
  const timestamp = Math.floor(Date.now() / 1000) - 5;

  let payload;
  let info;
  if (mode === 'receipt') {
    const tokenMint = tokenMintArg || randomMint();
    const tokenAmount = '1000000000'; // raw amount
    const decimals = 6;
    info = { tokenMint, source: sourceAddr };
    payload = [{
      signature,
      slot,
      timestamp,
      type: 'TRANSFER',
      source: 'SYSTEM_PROGRAM',
      fee: 5000,
      feePayer: sourceAddr,
      description: `${sourceAddr} transferred ${tokenAmount} of ${tokenMint} to ${wallet}`,
      transactionError: null,
      events: {},
      tokenTransfers: [{
        fromUserAccount: sourceAddr,
        toUserAccount: wallet,
        fromTokenAccount: 'SrcATA',
        toTokenAccount: 'DstATA',
        tokenAmount: Number(tokenAmount) / Math.pow(10, decimals),
        mint: tokenMint,
        tokenStandard: 'Fungible',
      }],
      nativeTransfers: [],
      accountData: [
        {
          account: wallet,
          // No SOL movement for the recipient — pure receipt.
          nativeBalanceChange: 0,
          tokenBalanceChanges: [{
            userAccount: wallet,
            tokenAccount: 'DstATA',
            mint: tokenMint,
            rawTokenAmount: { tokenAmount, decimals },
          }],
        },
        {
          account: sourceAddr,
          nativeBalanceChange: -5000, // just the fee
          tokenBalanceChanges: [{
            userAccount: sourceAddr,
            tokenAccount: 'SrcATA',
            mint: tokenMint,
            rawTokenAmount: { tokenAmount: '-' + tokenAmount, decimals },
          }],
        },
      ],
    }];
  } else {
    const tokenMint = tokenMintArg || DEFAULT_TOKEN_MINT;
    const solLamports = 2_500_000_000;
    const tokenAmount = '275000000';
    const decimals = 6;
    info = { tokenMint };
    const buy = mode === 'buy';
    payload = [{
      signature,
      slot,
      timestamp,
      type: 'SWAP',
      source: 'JUPITER',
      fee: 5000,
      feePayer: wallet,
      description: `${wallet} ${buy ? 'swapped 2.5 SOL for tokens' : 'swapped tokens for 2.5 SOL'}`,
      transactionError: null,
      events: {
        swap: {
          ...(buy ? {
            nativeInput:  { account: wallet, amount: String(solLamports) },
            tokenOutputs: [{
              userAccount: wallet,
              tokenAccount: 'TestATA',
              mint: tokenMint,
              rawTokenAmount: { tokenAmount, decimals },
            }],
            tokenInputs: [],
            nativeOutput: null,
          } : {
            nativeOutput: { account: wallet, amount: String(solLamports) },
            tokenInputs: [{
              userAccount: wallet,
              tokenAccount: 'TestATA',
              mint: tokenMint,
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
          mint: tokenMint,
          rawTokenAmount: { tokenAmount: (buy ? '' : '-') + tokenAmount, decimals },
        }],
      }],
    }];
  }

  console.log(`→ POST ${url}`);
  console.log(`  wallet: ${wallet}`);
  console.log(`  mode  : ${mode.toUpperCase()}`);
  console.log(`  token : ${info.tokenMint}`);
  if (info.source) console.log(`  source: ${info.source}`);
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
