import type {
  AddonContext,
  SnapshotHoldingInput,
} from '@wealthfolio/addon-sdk';
import type { SnapTradeAccount, SnapTradePosition } from '../types/snaptrade';
import { SnapTradeClient } from './snapTradeClient';

export const SECRET_CLIENT_ID = 'snaptrade.clientId';
export const SECRET_CONSUMER_KEY = 'snaptrade.consumerKey';
export const STORAGE_MAPPING = 'snaptrade.accountMapping';
export const STORAGE_AUTO_SYNC_ENABLED = 'snaptrade.autoSyncEnabled';
export const STORAGE_AUTO_SYNC_INTERVAL = 'snaptrade.autoSyncIntervalMin';
export const STORAGE_LAST_AUTO_SYNC = 'snaptrade.lastAutoSync';
export const STORAGE_INCLUDE_PAPER = 'snaptrade.includePaper';
export const DEFAULT_AUTO_SYNC_ENABLED = true;
export const DEFAULT_AUTO_SYNC_INTERVAL_MIN = 5;

export interface AccountSyncResult {
  snapTradeAccountId: string;
  name: string;
  wealthfolioAccountId: string;
  created: boolean;
  fetched: number;
  imported: number;
  skipped: number;
}

export interface SyncResult {
  accounts: AccountSyncResult[];
  error?: string;
}

export async function hasCredentials(ctx: AddonContext): Promise<boolean> {
  const clientId = await ctx.api.secrets.get(SECRET_CLIENT_ID);
  const consumerKey = await ctx.api.secrets.get(SECRET_CONSUMER_KEY);
  return Boolean(clientId && consumerKey);
}

export async function getAutoSyncSettings(ctx: AddonContext): Promise<{
  enabled: boolean;
  intervalMinutes: number;
}> {
  const [rawEnabled, rawInterval] = await Promise.all([
    ctx.api.storage.get(STORAGE_AUTO_SYNC_ENABLED),
    ctx.api.storage.get(STORAGE_AUTO_SYNC_INTERVAL),
  ]);
  const enabled = rawEnabled === null ? DEFAULT_AUTO_SYNC_ENABLED : rawEnabled === '1';
  const intervalMinutes = Number.parseInt(rawInterval ?? '', 10) || DEFAULT_AUTO_SYNC_INTERVAL_MIN;
  return { enabled, intervalMinutes: Math.max(1, intervalMinutes) };
}

export async function setAutoSyncSettings(
  ctx: AddonContext,
  settings: { enabled: boolean; intervalMinutes: number },
): Promise<void> {
  await Promise.all([
    ctx.api.storage.set(STORAGE_AUTO_SYNC_ENABLED, settings.enabled ? '1' : '0'),
    ctx.api.storage.set(STORAGE_AUTO_SYNC_INTERVAL, String(Math.max(1, settings.intervalMinutes))),
  ]);
}

export async function getLastSyncTime(ctx: AddonContext): Promise<string | null> {
  return ctx.api.storage.get(STORAGE_LAST_AUTO_SYNC);
}

export async function getIncludePaper(ctx: AddonContext): Promise<boolean> {
  const raw = await ctx.api.storage.get(STORAGE_INCLUDE_PAPER);
  return raw === null ? false : raw === '1';
}

export async function setIncludePaper(ctx: AddonContext, include: boolean): Promise<void> {
  await ctx.api.storage.set(STORAGE_INCLUDE_PAPER, include ? '1' : '0');
}

function accountName(account: SnapTradeAccount): string {
  const institution = account.institution_name ?? 'SnapTrade';
  const label = account.name ?? account.number ?? account.id;
  return `${institution} ${label}`.trim();
}

function localCalendarDate(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function mapPosition(position: SnapTradePosition): SnapshotHoldingInput | null {
  const instrument = position.instrument;
  const symbol = instrument?.symbol ?? instrument?.raw_symbol;
  const quantity = position.units ?? position.quantity;
  if (!symbol || quantity == null) return null;

  return {
    symbol,
    quantity: String(quantity),
    currency: position.currency ?? instrument?.currency ?? 'USD',
    averageCost: position.cost_basis != null ? String(position.cost_basis) : undefined,
    exchangeMic: instrument?.exchange ?? undefined,
    instrumentType: instrument?.kind ?? undefined,
    name: instrument?.description ?? undefined,
  };
}

async function findOrCreateHoldingsAccount(
  ctx: AddonContext,
  account: SnapTradeAccount,
  existingAccounts: Awaited<ReturnType<AddonContext['api']['accounts']['getAll']>>,
  mapping: Record<string, string>,
): Promise<{ id: string; created: boolean }> {
  const mappedId = mapping[account.id];
  const mapped = mappedId ? existingAccounts.find((candidate) => candidate.id === mappedId) : undefined;
  const existing =
    mapped?.trackingMode === 'HOLDINGS'
      ? mapped
      : existingAccounts.find(
          (candidate) =>
            candidate.provider === 'snaptrade' &&
            candidate.providerAccountId === account.id &&
            candidate.trackingMode === 'HOLDINGS',
        );

  if (existing) {
    if (mapping[account.id] !== existing.id) {
      mapping[account.id] = existing.id;
      await ctx.api.storage.set(STORAGE_MAPPING, JSON.stringify(mapping));
    }
    return { id: existing.id, created: false };
  }

  const created = await ctx.api.accounts.create({
    name: accountName(account),
    currency: account.balance?.total?.currency ?? 'USD',
    accountType: 'SECURITIES',
    trackingMode: 'HOLDINGS',
    provider: 'snaptrade',
    providerAccountId: account.id,
    isDefault: false,
    isActive: account.status !== 'closed',
  });
  mapping[account.id] = created.id;
  await ctx.api.storage.set(STORAGE_MAPPING, JSON.stringify(mapping));
  return { id: created.id, created: true };
}

export async function syncSnapTrade(
  ctx: AddonContext,
  onProgress: (message: string) => void,
): Promise<SyncResult> {
  const clientId = await ctx.api.secrets.get(SECRET_CLIENT_ID);
  const consumerKey = await ctx.api.secrets.get(SECRET_CONSUMER_KEY);
  if (!clientId || !consumerKey) {
    throw new Error('SnapTrade credentials are not set. Enter your Personal API key first.');
  }

  const client = new SnapTradeClient({
    clientId,
    consumerKey,
    request: (request) => ctx.api.network.request(request),
  });
  onProgress('Fetching current holdings from SnapTrade…');
  const snapAccounts = await client.listAccounts();
  const existingAccounts = await ctx.api.accounts.getAll();
  const rawMapping = await ctx.api.storage.get(STORAGE_MAPPING);
  const mapping: Record<string, string> = rawMapping ? JSON.parse(rawMapping) : {};
  const includePaper = await getIncludePaper(ctx);
  const snapshotDate = localCalendarDate();
  const results: AccountSyncResult[] = [];
  const accountIds = new Set<string>();

  for (const account of snapAccounts) {
    if (account.is_paper && !includePaper) continue;
    if (account.account_category && account.account_category !== 'INVESTMENT') continue;

    const { id: wealthfolioId, created } = await findOrCreateHoldingsAccount(
      ctx,
      account,
      existingAccounts,
      mapping,
    );
    onProgress(`Fetching holdings for ${accountName(account)}…`);
    const [{ results: positions }, balances] = await Promise.all([
      client.listPositions(account.id),
      client.listBalances(account.id),
    ]);
    const holdings = positions.map(mapPosition).filter((holding): holding is SnapshotHoldingInput => holding !== null);
    const cashBalances = Object.fromEntries(
      balances.flatMap((balance) => {
        const currency = balance.currency?.code;
        if (!currency || balance.cash == null) return [];
        return [[currency, String(balance.cash)]];
      }),
    );

    onProgress(`Saving holdings for ${accountName(account)}…`);
    await ctx.api.snapshots.save(wealthfolioId, holdings, cashBalances, snapshotDate);
    accountIds.add(wealthfolioId);
    results.push({
      snapTradeAccountId: account.id,
      name: accountName(account),
      wealthfolioAccountId: wealthfolioId,
      created,
      fetched: positions.length,
      imported: holdings.length,
      skipped: positions.length - holdings.length,
    });
  }

  const assetIds = new Set<string>();
  for (const accountId of accountIds) {
    const holdings = await ctx.api.portfolio.getHoldings(accountId);
    for (const holding of holdings) {
      if (holding.instrument?.id) assetIds.add(holding.instrument.id);
    }
  }
  if (assetIds.size > 0) {
    onProgress('Syncing market prices for holdings…');
    try {
      await ctx.api.market.sync([...assetIds], false);
    } catch (error) {
      ctx.api.logger.warn(`Market data sync failed: ${String(error)}`);
    }
  }
  onProgress('Refreshing portfolio…');
  await ctx.api.portfolio.update();
  return { accounts: results };
}

let syncInProgress = false;

export function isSyncRunning(): boolean {
  return syncInProgress;
}

export async function runSyncWithGuard(
  ctx: AddonContext,
  onProgress: (message: string) => void,
): Promise<SyncResult | null> {
  if (syncInProgress) return null;
  syncInProgress = true;
  try {
    const result = await syncSnapTrade(ctx, onProgress);
    await ctx.api.storage.set(STORAGE_LAST_AUTO_SYNC, new Date().toISOString());
    return result;
  } finally {
    syncInProgress = false;
  }
}

export async function runBackgroundSync(
  ctx: AddonContext,
  onProgress: (message: string) => void,
): Promise<SyncResult | null> {
  try {
    const result = await runSyncWithGuard(ctx, onProgress);
    if (result) {
      const total = result.accounts.reduce((sum, account) => sum + account.imported, 0);
      ctx.api.logger.info(`SnapTrade auto-sync: ${result.accounts.length} account(s), ${total} holding(s) saved`);
    }
    return result;
  } catch (error) {
    ctx.api.logger.error(`SnapTrade auto-sync failed: ${String(error)}`);
    ctx.api.toast.error(`SnapTrade auto-sync failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}
