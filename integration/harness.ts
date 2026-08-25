import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddonContext } from '@wealthfolio/addon-sdk';
import { ServerAPI } from './server-api';

export const ADDON_ID = 'snaptrade-sync-addon';

export const WF_BASE_URL = process.env.WF_BASE_URL ?? 'http://localhost:18088';
export const WF_CONTAINER = process.env.WF_CONTAINER ?? 'wealthfolio-itest';
export const WF_PORT = Number(process.env.WF_PORT ?? 18088);

export function containerLogs(): string {
  try {
    return execFileSync('docker', ['logs', WF_CONTAINER], { encoding: 'utf8' });
  } catch {
    return '';
  }
}

export function startContainer(): void {
  try {
    execFileSync('docker', ['rm', '-f', WF_CONTAINER], { stdio: 'pipe' });
  } catch {
    // container not running; fine
  }
  // Use a known-good 32-byte base64 key (openssl rand -base64 32)
  const secretKey = 'oCgYbcCs2UKS3FR0YM+wN+BZNVcZDaRD1WFsMzyjArg=';
  const env = [
    'WF_LISTEN_ADDR=0.0.0.0:8088',
    'WF_DB_PATH=/data/wealthfolio.db',
    `WF_SECRET_KEY=${secretKey}`,
    'WF_AUTH_REQUIRED=false',
    'WF_CORS_ALLOW_ORIGINS=*',
  ];
  const runArgs = [
    'run',
    '--rm',
    '-d',
    '--name',
    WF_CONTAINER,
    ...env.flatMap((e) => ['-e', e]),
    '-p',
    `${WF_PORT}:8088`,
    'wealthfolio/wealthfolio:latest',
  ];
  execFileSync('docker', runArgs, { stdio: 'pipe' });
}

export function stopContainer(): void {
  try {
    execFileSync('docker', ['rm', '-f', WF_CONTAINER], { stdio: 'pipe' });
  } catch {
    // not running
  }
}

export async function waitForHealthy(timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: Error | null = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${WF_BASE_URL}/api/v1/healthz`);
      if (response.ok) return;
    } catch (error) {
      lastError = error as Error;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Wealthfolio server did not become healthy: ${lastError?.message}`);
}

export function loadSnapTradeCredentials(): { clientId: string; consumerKey: string } {
  const envPath = resolve(__dirname, '../.env');
  const content = readFileSync(envPath, 'utf8');
  const clientId = content.match(/^SNAPTRADE_CLIENT_ID=(.+)$/m)?.[1]?.trim();
  const consumerKey = content.match(/^SNAPTRADE_CONSUMER_KEY=(.+)$/m)?.[1]?.trim();
  if (!clientId || !consumerKey) {
    throw new Error(
      'SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY must be set in .env',
    );
  }
  return { clientId, consumerKey };
}

export function createContext(api: ServerAPI): AddonContext {
  return {
    ui: { root: {} as HTMLElement },
    sidebar: {
      addItem: () => ({ remove: () => {} }),
    },
    router: {
      add: () => {},
    },
    assets: {
      list: () => [],
      has: () => false,
      getBlob: async () => {
        throw new Error('not implemented');
      },
      getUrl: async () => {
        throw new Error('not implemented');
      },
    },
    onDisable: () => {},
    api,
  } as AddonContext;
}

/**
 * Delete every account via the server API. Holdings, snapshots, activities, and
 * valuations are scoped to the account so they go away with it — no DB access.
 * Then wipe the small set of addon-scoped storage keys the sync writes. Call in
 * afterEach for per-test isolation, or once in afterAll for suite teardown.
 */
export async function resetServerState(api: ServerAPI): Promise<void> {
  const accounts = await api.accounts.getAll().catch(() => []);
  for (const account of accounts) {
    try {
      await api.accounts.delete(account.id);
    } catch {
      // already gone / race — fine
    }
  }
  // Addon-scoped keys syncSnapTrade writes. Missing keys are fine (204/404).
  const keys = [
    'snaptrade.accountMapping',
    'snaptrade.includePaper',
    'snaptrade.includeBanking',
    'snaptrade.lastAutoSync',
    'snaptrade.autoSyncEnabled',
    'snaptrade.autoSyncIntervalMin',
  ];
  for (const account of accounts) {
    const sid = (account as any).providerAccountId as string | undefined;
    if (sid) {
      keys.push(`snaptrade.lastActivity.${sid}`);
      // Legacy single-cash key (pre-reconcile) and new per-symbol/per-ccy opening keys
      keys.push(`snaptrade.openingCash.${sid}`);
      keys.push(`snaptrade.opening.${account.id}`);
      // Best-effort sweep of per-symbol/currency opening keys written under the new prefix
      // We don't have a listKeys API, so we delete the common symbols/currencies seen in fixtures.
      for (const sym of ['AAPL', 'MSFT', 'TSLA', 'SPY', 'BTC', 'NVDA', 'GOOGL', 'FXAIX', 'SPAXX']) {
        keys.push(`snaptrade.opening.${account.id}.${sym}`);
      }
      for (const ccy of ['USD', 'CAD', 'EUR', 'GBP']) {
        keys.push(`snaptrade.opening.${account.id}.cash.${ccy}`);
      }
    }
  }
  for (const key of keys) {
    try {
      await api.storage.delete(key);
    } catch {
      // not set — fine
    }
  }
}

export async function setUpIntegrationTarget(): Promise<{ api: ServerAPI; ctx: AddonContext }> {
  startContainer();
  await waitForHealthy();

  const api = new ServerAPI(WF_BASE_URL, ADDON_ID);
  const { clientId, consumerKey } = loadSnapTradeCredentials();
  await api.secrets.set('snaptrade.clientId', clientId);
  await api.secrets.set('snaptrade.consumerKey', consumerKey);

  return { api, ctx: createContext(api) };
}
