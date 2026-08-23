/**
 * Live connectivity and holdings check for the SnapTrade Personal API.
 * Reads credentials from the gitignored `.env` file.
 */
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const API_BASE = 'https://api.snaptrade.com/api/v1';

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

try {
  process.loadEnvFile?.(join(ROOT, '.env'));
} catch {
  loadEnvFile(join(ROOT, '.env'));
}
loadEnvFile(join(ROOT, '.env'));

const clientId = process.env.SNAPTRADE_CLIENT_ID;
const consumerKey = process.env.SNAPTRADE_CONSUMER_KEY;
if (!clientId || !consumerKey) {
  console.error('Missing SnapTrade credentials. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

function stringifyOrdered(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stringifyOrdered).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stringifyOrdered(value[key])}`).join(',')}}`;
}

async function request(path) {
  const query = new URLSearchParams({
    clientId,
    timestamp: Math.floor(Date.now() / 1000).toString(),
  }).toString();
  const payload = { content: null, path: `/api/v1${path}`, query };
  const signature = createHmac('sha256', consumerKey)
    .update(stringifyOrdered(payload))
    .digest('base64');
  const response = await fetch(`${API_BASE}${path}?${query}`, {
    headers: { Accept: 'application/json', Signature: signature },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`SnapTrade API error ${response.status}: ${body.slice(0, 500)}`);
  return body ? JSON.parse(body) : null;
}

console.log(`Testing SnapTrade holdings connection (clientId ${clientId})...\n`);
const accounts = await request('/accounts');
console.log(`Connected. ${accounts.length} account(s) found:\n`);

for (const account of accounts) {
  const [balances, positions] = await Promise.all([
    request(`/accounts/${account.id}/balances`),
    request(`/accounts/${account.id}/positions/all`),
  ]);
  const cash = (balances ?? []).reduce((sum, balance) => sum + Number(balance.cash ?? 0), 0);
  const holdings = positions?.results ?? [];
  const value = holdings.reduce(
    (sum, position) => sum + Number(position.market_value ?? Number(position.units ?? 0) * Number(position.price ?? 0)),
    0,
  );
  console.log(`  - ${account.name ?? account.number ?? account.id}`);
  console.log(`    Cash: ${cash.toFixed(2)} ${balances?.[0]?.currency?.code ?? ''}`);
  console.log(`    Positions: ${holdings.length}`);
  console.log(`    Non-cash position value: ${value.toFixed(2)}`);
  for (const position of holdings) {
    console.log(`      ${position.instrument?.symbol ?? '?'}  qty=${position.units ?? position.quantity ?? '?'}  price=${position.price ?? '?'}`);
  }
}

console.log('\nHoldings connection test passed ✓');
