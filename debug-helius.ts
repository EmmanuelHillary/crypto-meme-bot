import 'dotenv/config';
import axios from 'axios';

const HELIUS_API_KEY = process.env.HELIUS_API_KEY!;
const WALLET = 'F5jWYuiDLTiaLYa54D88YbpXgEsA6NKHzWy4SN4bMYjt';

async function main() {
  // Fetch 100 signatures, not 5
  const sigsResp = await axios.post(
    `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'getSignaturesForAddress',
      params: [WALLET, { limit: 100 }],
    }
  );
  const sigs = sigsResp.data.result.map((r: any) => r.signature);
  console.log(`Got ${sigs.length} signatures`);

  // Enrich in one batch (Helius accepts up to 100)
  const enriched = await axios.post(
    `https://api.helius.xyz/v0/transactions?api-key=${HELIUS_API_KEY}`,
    { transactions: sigs }
  );

  // Count by type and source
  const typeCounts: Record<string, number> = {};
  const sourceCounts: Record<string, number> = {};
  let swapEventCount = 0;
  const swapTypes = new Set<string>();
  const swapSources = new Set<string>();

  for (const tx of enriched.data) {
    typeCounts[tx.type] = (typeCounts[tx.type] || 0) + 1;
    sourceCounts[tx.source] = (sourceCounts[tx.source] || 0) + 1;
    if (tx.events?.swap) {
      swapEventCount++;
      swapTypes.add(tx.type);
      swapSources.add(tx.source);
    }
  }

  console.log('\n=== TRANSACTION TYPES ===');
  console.log(typeCounts);
  console.log('\n=== TRANSACTION SOURCES ===');
  console.log(sourceCounts);
  console.log(`\nTransactions with events.swap populated: ${swapEventCount}`);
  console.log('Types that had swap events:', [...swapTypes]);
  console.log('Sources that had swap events:', [...swapSources]);

  // Show one example with a swap event, if any
  const firstSwap = enriched.data.find((tx: any) => tx.events?.swap);
  if (firstSwap) {
    console.log('\n=== EXAMPLE SWAP TRANSACTION ===');
    console.log(JSON.stringify(firstSwap, null, 2).slice(0, 3000));
  } else {
    console.log('\nNo swap events found in first 100 transactions.');
  }
}

main().catch((e) => console.error('ERROR:', e.response?.data || e.message));