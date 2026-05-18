/* eslint-disable no-console */
/**
 * test-sheets.js — verify Google Sheets connectivity.
 *
 * What it checks:
 *   1. Service account JSON file exists and parses
 *   2. We can authenticate
 *   3. We can read the sheet metadata (proves the SA email has access)
 *   4. We can append a test row to the configured tab
 *
 * Run:    npm run test:sheets
 * Cleanup: the appended row is real — delete manually or leave as a marker.
 *
 * Common failure modes:
 *   - "The caller does not have permission" -> share the sheet with the
 *     service-account email (in the JSON `client_email` field) as Editor.
 *   - "Requested entity was not found" -> wrong GOOGLE_SHEETS_ID.
 *   - "Unable to parse range" -> tab name in GOOGLE_SHEETS_TAB doesn't exist.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

async function main() {
  const sheetsId = process.env.GOOGLE_SHEETS_ID;
  const tab = process.env.GOOGLE_SHEETS_TAB || 'Trades';

  if (!sheetsId) throw new Error('GOOGLE_SHEETS_ID is not set in .env');

  const { credentials, source } = loadServiceAccountCredentials();
  if (!credentials.client_email || !credentials.private_key) {
    throw new Error('Service account JSON is missing client_email or private_key');
  }

  console.log('→ Service account:', credentials.client_email, `(from ${source})`);
  console.log('→ Spreadsheet ID :', sheetsId);
  console.log('→ Tab            :', tab);

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });

  const sheets = google.sheets({ version: 'v4', auth });

  console.log('\n[1/3] Reading spreadsheet metadata...');
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetsId });
  console.log('    Title:', meta.data.properties && meta.data.properties.title);
  const tabNames = (meta.data.sheets || []).map((s) => s.properties && s.properties.title);
  console.log('    Tabs :', tabNames.join(', '));

  if (!tabNames.includes(tab)) {
    console.warn(`    ⚠️  Tab "${tab}" does not exist — append will fail.`);
    console.warn('    Either create the tab or change GOOGLE_SHEETS_TAB.');
  }

  console.log('\n[2/3] Reading first row of tab to confirm read access...');
  const head = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetsId,
    range: `${tab}!A1:Z1`,
  });
  console.log('    Row 1:', head.data.values ? head.data.values[0] : '(empty)');

  console.log('\n[3/3] Appending a test row...');
  const ts = new Date().toISOString();
  const testRow = [
    ts,
    'TEST_WALLET',
    'Sheets Connectivity Test',
    'INFO',
    'n/a',
    'n/a',
    'n/a',
    0,
    0,
    0,
    0,
    0,
    0,
    'n/a',
    `test-${Date.now()}`,
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    'Written by scripts/test-sheets.js',
    '',
  ];
  const append = await sheets.spreadsheets.values.append({
    spreadsheetId: sheetsId,
    range: `${tab}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [testRow] },
  });
  console.log('    Updated range:', append.data.updates && append.data.updates.updatedRange);

  console.log('\n✅ Google Sheets connectivity OK.');
}

// ---------------------------------------------------------------------------
// Credential loader — same priority as src/journal/sheets.ts:
//   1. GOOGLE_SERVICE_ACCOUNT_B64 (production / Railway)
//   2. GOOGLE_SERVICE_ACCOUNT_PATH file on disk (local dev)
// ---------------------------------------------------------------------------
function loadServiceAccountCredentials() {
  const b64 = process.env.GOOGLE_SERVICE_ACCOUNT_B64;
  if (b64 && b64.length > 0) {
    let decoded;
    try {
      decoded = Buffer.from(b64, 'base64').toString('utf8');
    } catch (err) {
      throw new Error(
        `Failed to base64-decode GOOGLE_SERVICE_ACCOUNT_B64: ${err.message}`
      );
    }
    return {
      credentials: JSON.parse(decoded),
      source: 'GOOGLE_SERVICE_ACCOUNT_B64',
    };
  }
  const saPath = process.env.GOOGLE_SERVICE_ACCOUNT_PATH || './service-account.json';
  const absSaPath = path.resolve(process.cwd(), saPath);
  if (!fs.existsSync(absSaPath)) {
    throw new Error(
      `Service account file not found at ${absSaPath} and ` +
        'GOOGLE_SERVICE_ACCOUNT_B64 is not set.'
    );
  }
  return {
    credentials: JSON.parse(fs.readFileSync(absSaPath, 'utf8')),
    source: absSaPath,
  };
}

main().catch((err) => {
  console.error('\n❌ Sheets test failed:', err.message);
  if (err.errors) console.error(JSON.stringify(err.errors, null, 2));
  process.exit(1);
});
