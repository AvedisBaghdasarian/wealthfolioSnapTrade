/**
 * Record live SnapTrade API responses into anonymized fixture files.
 *
 * Usage:
 *   pnpm record    # always prompts for credentials (never reads .env)
 *
 * For each account the script records positions, balances and full activity
 * history, strips everything except the fields the addon's accounting uses,
 * replaces account/activity identifiers with deterministic pseudonyms, and
 * writes one JSON file per account to integration/fixtures/<anon-id>.json —
 * the same shape the offline accounting tests consume.
 *
 * The output still contains real quantities and balances (they ARE the data we
 * debug). Review before committing or sharing.
 */
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const FIXTURES_DIR = join(ROOT, 'integration', 'fixtures');
const API_BASE = 'https://api.snaptrade.com/api/v1';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
console.log('Enter the SnapTrade credentials for the connection you want to record:');
const clientId = (await rl.question('SNAPTRADE_CLIENT_ID: ')).trim();
const consumerKey = (await rl.question('SNAPTRADE_CONSUMER_KEY: ')).trim();
rl.close();
if (!clientId || !consumerKey) {
  console.error('Both keys are required.');
  process.exit(1);
}

// --- SnapTrade client (same signing scheme as src/lib/snapTradeClient.ts) ---

function stringifyOrdered(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stringifyOrdered).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stringifyOrdered(value[key])}`).join(',')}}`;
}

async function signedFetch(path, extraQuery = {}) {
  const params = new URLSearchParams({
    clientId,
    timestamp: Math.floor(Date.now() / 1000).toString(),
    ...extraQuery,
  });
  const query = params.toString();
  const payload = { content: null, path: `/api/v1${path}`, query };
  const signature = createHmac('sha256', consumerKey)
    .update(stringifyOrdered(payload))
    .digest('base64');
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API_BASE}${path}?${query}`, {
      headers: { Accept: 'application/json', Signature: signature },
    });
    if (response.status === 429 && attempt < 5) {
      const retryAfter = Number(response.headers.get('retry-after') ?? 0);
      const waitMs = retryAfter > 0 ? retryAfter * 1000 : 2 ** (attempt + 1) * 1000;
      console.warn(`  rate limited, waiting ${Math.round(waitMs / 1000)}s…`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    const body = await response.text();
    if (!response.ok) throw new Error(`SnapTrade API error ${response.status}: ${body.slice(0, 500)}`);
    return body ? JSON.parse(body) : null;
  }
}

async function listActivities(accountId) {
  const all = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const page = await signedFetch(`/accounts/${accountId}/activities`, {
      offset: String(offset),
      limit: String(pageSize),
    });
    const data = page?.data ?? [];
    all.push(...data);
    if (data.length < pageSize) break;
  }
  return all;
}

// --- Anonymization: keep only accounting-relevant fields ---

/** Deterministic pseudonym — stable across runs, non-reversible. */
function pseudonym(id, salt) {
  return createHmac('sha256', `fixture-anonymizer:${salt}`).update(String(id)).digest('hex').slice(0, 8);
}

const accountIdMap = new Map();
function anonAccountId(id) {
  if (!accountIdMap.has(id)) accountIdMap.set(id, `anon-${pseudonym(id, 'account')}`);
  return accountIdMap.get(id);
}

function pick(obj, fields) {
  const out = {};
  for (const [key, transform] of Object.entries(fields)) {
    const value = obj?.[key];
    if (value === undefined) continue;
    out[key] = transform ?? value;
  }
  return out;
}

// Account: drop ids/numbers/authorization; keep classification + sync metadata.
function anonAccount(account) {
  return {
    ...pick(account, {
      name: null,
      institution_name: null,
      raw_type: null,
      status: null,
      is_paper: null,
      account_category: null,
    }),
    id: anonAccountId(account.id),
    balance: pick(account.balance ?? {}, {
      total: (total) => pick(total ?? {}, { amount: null, currency: null }),
    }),
    sync_status: pick(account.sync_status ?? {}, {
      transactions: (t) =>
        pick(t ?? {}, { first_transaction_date: null, last_successful_sync: null, initial_sync_completed: null }),
      holdings: (h) => pick(h ?? {}, { last_successful_sync: null, initial_sync_completed: null }),
    }),
  };
}

// Positions: symbol metadata + quantities only. Drop instrument UUIDs / FIGI codes.
function anonPosition(position) {
  return {
    instrument: pick(position.instrument ?? {}, {
      kind: null,
      symbol: null,
      raw_symbol: null,
      description: null,
      currency: null,
      exchange: null,
    }),
    units: position.units ?? position.quantity ?? null,
    price: position.price ?? null,
    cost_basis: position.cost_basis ?? null,
    currency: position.currency ?? null,
    cash_equivalent: position.cash_equivalent,
  };
}

// Balances: cash + buying power per currency.
function anonBalance(balance) {
  return {
    currency: pick(balance.currency ?? {}, { code: null }),
    cash: balance.cash ?? null,
    buying_power: balance.buying_power ?? null,
  };
}

// Activities: accounting fields only; per-user activity id replaced by pseudonym.
function anonActivity(activity) {
  const out = pick(activity, {
    type: null,
    description: null,
    trade_date: null,
    settlement_date: null,
    amount: null,
    units: null,
    price: null,
    fee: null,
    fx_rate: null,
    option_type: null,
  });
  out.id = `act-${pseudonym(activity.id, 'activity')}`;
  out.symbol = activity.symbol
    ? {
        ...pick(activity.symbol, { symbol: null, raw_symbol: null, description: null }),
        currency: pick(activity.symbol.currency ?? {}, { code: null }),
        exchange: pick(activity.symbol.exchange ?? {}, { code: null, mic_code: null }),
        type: pick(activity.symbol.type ?? {}, { code: null, description: null }),
      }
    : null;
  out.currency = pick(activity.currency ?? {}, { code: null });
  return out;
}

// --- Main ---

console.log(`Fetching SnapTrade data (clientId ${clientId})…`);
const accounts = (await signedFetch('/accounts')) ?? [];
if (accounts.length === 0) {
  console.error('No accounts returned — check credentials/permissions.');
  process.exit(1);
}

mkdirSync(FIXTURES_DIR, { recursive: true });

for (const account of accounts) {
  const anonId = anonAccountId(account.id);
  console.log(`\nAccount ${account.name ?? account.id} -> ${anonId}`);
  const [{ results: positions }, balances] = await Promise.all([
    signedFetch(`/accounts/${account.id}/positions/all`),
    signedFetch(`/accounts/${account.id}/balances`),
  ]);
  console.log(`  positions: ${positions?.length ?? 0}, fetching full activity history…`);
  const activities = await listActivities(account.id);
  console.log(`  activities: ${activities.length}`);

  const fixture = {
    _recorded_at: new Date().toISOString(),
    account: anonAccount(account),
    positions: (positions ?? []).map(anonPosition),
    balances: (balances ?? []).map(anonBalance),
    activities: activities.map(anonActivity),
  };

  const outPath = join(FIXTURES_DIR, `${anonId}.json`);
  writeFileSync(outPath, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`  wrote ${outPath}`);
}

console.log(`\nDone. ${accounts.length} fixture file(s) in integration/fixtures/.`);
console.log('Note: files contain real quantities/balances (needed for accounting debugs) — review before committing/sharing.');
