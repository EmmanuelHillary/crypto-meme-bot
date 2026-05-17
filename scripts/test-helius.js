/* eslint-disable no-console */
/**
 * test-helius.js — verify Helius API connectivity.
 *
 * What it checks:
 *   1. RPC `getHealth` (proves API key works)
 *   2. RPC `getSlot` (returns a fresh slot number)
 *   3. Lists existing webhooks (proves Webhooks API is reachable)
 *
 * Run: npm run test:helius
 *
 * It does NOT create or modify webhooks — that happens at app startup
 * and via /syncwebhook in Phase C.
 */

require('dotenv').config();
const axios = require('axios').default;

async function main() {
  const apiKey = process.env.HELIUS_API_KEY;
  if (!apiKey) throw new Error('HELIUS_API_KEY is not set in .env');

  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
  const webhookUrl = `https://api.helius.xyz/v0/webhooks?api-key=${apiKey}`;

  console.log('[1/3] RPC getHealth...');
  const health = await rpc(rpcUrl, 'getHealth', []);
  console.log('    →', health.result || health);

  console.log('\n[2/3] RPC getSlot...');
  const slot = await rpc(rpcUrl, 'getSlot', []);
  console.log('    → slot:', slot.result);

  console.log('\n[3/3] Listing webhooks...');
  const list = await axios.get(webhookUrl, { timeout: 10_000 });
  if (!Array.isArray(list.data)) {
    console.warn('    ⚠️  Unexpected response shape:', list.data);
  } else if (list.data.length === 0) {
    console.log('    → no webhooks registered yet (expected on first run)');
  } else {
    console.log(`    → ${list.data.length} webhook(s) registered:`);
    for (const w of list.data) {
      console.log(
        `       id=${w.webhookID}  type=${w.transactionTypes && w.transactionTypes.join('|')}  addrs=${(w.accountAddresses || []).length}`
      );
      console.log(`         url=${w.webhookURL}`);
    }
  }

  console.log('\n✅ Helius connectivity OK.');
}

async function rpc(url, method, params) {
  const res = await axios.post(
    url,
    { jsonrpc: '2.0', id: 1, method, params },
    { timeout: 10_000 }
  );
  if (res.data.error) {
    throw new Error(`RPC ${method} failed: ${JSON.stringify(res.data.error)}`);
  }
  return res.data;
}

main().catch((err) => {
  console.error('\n❌ Helius test failed:', err.message);
  if (err.response && err.response.data) {
    console.error(JSON.stringify(err.response.data, null, 2));
  }
  process.exit(1);
});
