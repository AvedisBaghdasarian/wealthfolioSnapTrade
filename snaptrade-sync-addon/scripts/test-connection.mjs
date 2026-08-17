/**
 * Quick connectivity test for the SnapTrade Personal API.
 *
 * Reads SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY from a gitignored
 * `.env` file in the addon root, signs a request exactly like the addon does,
 * and hits the live SnapTrade API to list accounts and a sample of activities.
 *
 * Usage:
 *   cp .env.example .env    # then fill in your keys
 *   pnpm test:connection
 */
import { createHmac } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const API_BASE = 'https://api.snaptrade.com/api/v1';

// --- env loading (process.loadEnvFile with a manual fallback) ---------------
function loadEnvFile(path) {
  if (!existsSync(path)) return;
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

try {
  await import('node:process');
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(join(ROOT, '.env'));
  } else {
    loadEnvFile(join(ROOT, '.env'));
  }
} catch {
  loadEnvFile(join(ROOT, '.env'));
}

const clientId = process.env.SNAPTRADE_CLIENT_ID;
const consumerKey = process.env.SNAPTRADE_CONSUMER_KEY;

if (!clientId || !consumerKey) {
  console.error('Missing SnapTrade credentials.');
  console.error('Copy .env.example to .env and set SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY.');
  process.exit(1);
}

// --- request signing (identical to src/lib/signer.ts) ------------------------
function stringifyOrdered(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stringifyOrdered).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stringifyOrdered(value[k])}`).join(',')}}`;
}

function buildQuery(extra = {}) {
  const params = new URLSearchParams();
  params.set('clientId', clientId);
  params.set('timestamp', Math.floor(Date.now() / 1000).toString());
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) params.set(key, value);
  }
  return params.toString();
}

async function request(path, extra = {}) {
  const query = buildQuery(extra);
  const payload = { content: null, path: `/api/v1${path}`, query };
  const signature = createHmac('sha256', consumerKey).update(stringifyOrdered(payload)).digest('base64');

  const response = await fetch(`${API_BASE}${path}?${query}`, {
    headers: {
      Accept: 'application/json',
      Signature: signature,
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`SnapTrade API error ${response.status}: ${body.slice(0, 500)}`);
  }
  return body ? JSON.parse(body) : null;
}

// --- test -------------------------------------------------------------------
console.log(`Testing SnapTrade connection (clientId ${clientId})...\n`);

const accounts = await request('/accounts');
console.log(`Connected. ${accounts.length} account(s) found:\n`);

for (const account of accounts) {
  const total = account.balance?.total;
  const value = total ? `${total.amount} ${total.currency}` : 'n/a';
  console.log(
    `  - ${account.name ?? account.number ?? account.id}` +
      `  [${account.account_category ?? account.raw_type ?? '?'}]` +
      `  balance: ${value}`,
  );
}

const seenTypes = new Set();
for (const account of accounts) {
  const { data } = await request(`/accounts/${account.id}/activities`, { limit: '10' });
  const sample = data ?? [];
  console.log(
    `\n  ${account.name ?? account.id}: ${sample.length} recent activit${sample.length === 1 ? 'y' : 'ies'}`,
  );
  for (const activity of sample.slice(0, 5)) {
    seenTypes.add(activity.type);
    const sym = activity.symbol?.symbol ?? '';
    const amount = activity.amount ?? 0;
    const units = activity.units ?? '';
    console.log(`    ${activity.trade_date?.slice(0, 10) ?? '?'}  ${String(activity.type).padEnd(18)} ${sym.padEnd(8)} qty=${units} amount=${amount}`);
  }
}

console.log(`\nDistinct activity types seen: ${[...seenTypes].sort().join(', ')}`);
console.log('\nConnection test passed ✓');
