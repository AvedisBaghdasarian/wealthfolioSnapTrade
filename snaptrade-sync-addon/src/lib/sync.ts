import type { ActivityImport, AddonContext, ImportActivitiesResult } from '@wealthfolio/addon-sdk';
import type { SnapTradeActivity, SnapTradeAccount } from '../types/snaptrade';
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
const LAST_SYNC_PREFIX = 'snaptrade.lastSync.';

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
  const intervalMinutes =
    Number.parseInt(rawInterval ?? '', 10) || DEFAULT_AUTO_SYNC_INTERVAL_MIN;
  return { enabled, intervalMinutes: Math.max(1, intervalMinutes) };
}

export async function setAutoSyncSettings(
  ctx: AddonContext,
  settings: { enabled: boolean; intervalMinutes: number },
): Promise<void> {
  await Promise.all([
    ctx.api.storage.set(STORAGE_AUTO_SYNC_ENABLED, settings.enabled ? '1' : '0'),
    ctx.api.storage.set(
      STORAGE_AUTO_SYNC_INTERVAL,
      String(Math.max(1, settings.intervalMinutes)),
    ),
  ]);
}

/** Timestamp (ISO) of the last successful sync, if any. */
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

const TRANSFER_OUT_TYPES = new Set([
  'TRANSFER',
  'TRANSFER_OUT',
  'EXTERNAL_ASSET_TRANSFER_OUT',
  'INTERNAL_ASSET_TRANSFER_OUT',
  'INTERNAL_CASH_TRANSFER_OUT',
]);
const TRANSFER_IN_TYPES = new Set([
  'TRANSFER',
  'TRANSFER_IN',
  'EXTERNAL_ASSET_TRANSFER_IN',
  'INTERNAL_ASSET_TRANSFER_IN',
  'INTERNAL_CASH_TRANSFER_IN',
]);

function mapTransfer(
  activity: SnapTradeActivity,
  base: ActivityImport,
  symbol: string | undefined,
  outflow: boolean,
): ActivityImport {
  const isAssetTransfer = Boolean(symbol && activity.units != null);
  if (isAssetTransfer) {
    return {
      ...base,
      activityType: outflow ? 'TRANSFER_OUT' : 'TRANSFER_IN',
      quantity: Math.abs(activity.units as number),
      unitPrice: activity.price,
      amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
    };
  }
  return {
    ...base,
    activityType: outflow ? 'TRANSFER_OUT' : 'TRANSFER_IN',
    amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
  };
}

/** Map a single SnapTrade activity to a Wealthfolio import row. */
function mapActivity(accountId: string, activity: SnapTradeActivity): ActivityImport {
  const type = (activity.type ?? '').toUpperCase();
  const symbol = activity.symbol?.symbol;
  const date = (activity.trade_date ?? '').slice(0, 10);
  const currency = activity.currency?.code ?? activity.symbol?.currency?.code ?? 'USD';

  const base: ActivityImport = {
    accountId,
    currency,
    activityType: 'UNKNOWN',
    date,
    symbol: symbol ?? '',
    comment: activity.description ?? undefined,
    isValid: true,
    isDraft: false,
  };

  switch (type) {
    case 'BUY':
    case 'PURCHASE':
      return {
        ...base,
        activityType: 'BUY',
        quantity: activity.units,
        unitPrice: activity.price,
        fee: activity.fee,
      };
    case 'SELL':
    case 'SALE':
      return {
        ...base,
        activityType: 'SELL',
        quantity: activity.units != null ? Math.abs(activity.units) : undefined,
        unitPrice: activity.price,
        fee: activity.fee,
      };
    case 'DIVIDEND':
    case 'SUBSTITUTE_DIVIDEND':
    case 'DISTRIBUTION':
      return {
        ...base,
        activityType: 'DIVIDEND',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
        fee: activity.fee,
      };
    case 'RETURN_OF_CAPITAL':
      return {
        ...base,
        activityType: 'DIVIDEND',
        subtype: 'RETURN_OF_CAPITAL',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'REI':
      return {
        ...base,
        activityType: 'DIVIDEND',
        subtype: 'DRIP',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
        quantity: activity.units,
        unitPrice: activity.price,
      };
    case 'STOCK_DIVIDEND':
      return {
        ...base,
        activityType: 'ADJUSTMENT',
        quantity: activity.units,
        unitPrice: activity.price,
      };
    case 'INTEREST':
      return {
        ...base,
        activityType: 'INTEREST',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'CONTRIBUTION':
    case 'DEPOSIT':
    case 'TRANSFER_IN':
      return {
        ...base,
        activityType: 'DEPOSIT',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'WITHDRAWAL':
    case 'TRANSFER_OUT':
      return {
        ...base,
        activityType: 'WITHDRAWAL',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'FEE':
      return {
        ...base,
        activityType: 'FEE',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'TAX':
      return {
        ...base,
        activityType: 'TAX',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'REBATE':
      return {
        ...base,
        activityType: 'CREDIT',
        subtype: 'REBATE',
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'SPLIT':
      return {
        ...base,
        activityType: 'SPLIT',
        amount: activity.units ?? 1,
      };
    case 'REVERSE_SPLIT':
      return {
        ...base,
        activityType: 'SPLIT',
        subtype: 'REVERSE_SPLIT',
        amount: activity.units ?? 1,
      };
    case 'SPINOFF':
    case 'STOCK_MERGER':
    case 'ADJUSTMENT':
      return {
        ...base,
        activityType: 'ADJUSTMENT',
        quantity: activity.units != null ? Math.abs(activity.units) : undefined,
        unitPrice: activity.price,
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'OPTIONEXPIRATION':
    case 'OPTIONASSIGNMENT':
    case 'OPTIONEXERCISE':
      return {
        ...base,
        activityType: 'ADJUSTMENT',
        quantity: activity.units != null ? Math.abs(activity.units) : undefined,
        amount: activity.amount != null ? Math.abs(activity.amount) : undefined,
      };
    case 'TRANSFER':
    case 'EXTERNAL_ASSET_TRANSFER_IN':
    case 'EXTERNAL_ASSET_TRANSFER_OUT':
    case 'INTERNAL_ASSET_TRANSFER_IN':
    case 'INTERNAL_ASSET_TRANSFER_OUT':
    case 'INTERNAL_CASH_TRANSFER_IN':
    case 'INTERNAL_CASH_TRANSFER_OUT':
      return mapTransfer(
        activity,
        base,
        symbol,
        TRANSFER_OUT_TYPES.has(type) || (type === 'TRANSFER' && (activity.amount ?? 0) < 0),
      );
    default:
      return base;
  }
}

function summarizeImport(result: ImportActivitiesResult): { imported: number; skipped: number } {
  return {
    imported: result.summary.imported ?? 0,
    skipped: (result.summary.skipped ?? 0) + (result.summary.duplicates ?? 0),
  };
}

/**
 * Fetch SnapTrade accounts and import their transaction history into
 * Wealthfolio. Idempotent: accounts are created once and remembered in
 * addon storage; each account only re-fetches activities since its last
 * successful sync.
 */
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

  onProgress('Fetching accounts from SnapTrade…');
  const snapAccounts = await client.listAccounts();

  const existingAccounts = await ctx.api.accounts.getAll();
  const rawMapping = await ctx.api.storage.get(STORAGE_MAPPING);
  const mapping: Record<string, string> = rawMapping ? JSON.parse(rawMapping) : {};

  const endDate = new Date().toISOString().slice(0, 10);
  const results: AccountSyncResult[] = [];
  const symbolsToSync = new Set<string>();
  const includePaper = await getIncludePaper(ctx);

  for (const account of snapAccounts) {
    if (account.is_paper && !includePaper) continue;
    if (account.account_category && account.account_category !== 'INVESTMENT') continue;

    let wealthfolioId = mapping[account.id];
    let created = false;
    if (!wealthfolioId) {
      const match = existingAccounts.find(
        (a) => a.provider === 'snaptrade' && a.providerAccountId === account.id,
      );
      if (match) wealthfolioId = match.id;
    }
    if (!wealthfolioId) {
      onProgress(`Creating account for ${accountName(account)}…`);
      const createdAccount = await ctx.api.accounts.create({
        name: accountName(account),
        currency: account.balance?.total?.currency ?? 'USD',
        accountType: 'SECURITIES',
        trackingMode: 'TRANSACTIONS',
        provider: 'snaptrade',
        providerAccountId: account.id,
        isDefault: false,
        isActive: account.status !== 'closed',
      });
      wealthfolioId = createdAccount.id;
      created = true;
      mapping[account.id] = wealthfolioId;
      await ctx.api.storage.set(STORAGE_MAPPING, JSON.stringify(mapping));
    }

    const lastSync = await ctx.api.storage.get(`${LAST_SYNC_PREFIX}${account.id}`);
    const startDate = lastSync ?? undefined;

    onProgress(
      `Importing activities for ${accountName(account)}${startDate ? ` since ${startDate}` : ''}…`,
    );
    const activities = await client.listActivities(account.id, startDate, endDate);
    const rows = activities
      .filter((activity) => (activity.trade_date ?? '').slice(0, 10))
      .map((activity) => mapActivity(wealthfolioId as string, activity));

    let imported = 0;
    let skipped = 0;
    if (rows.length > 0) {
      const checked = await ctx.api.activities.checkImport(rows);
      const importResult = await ctx.api.activities.import(checked);
      const summary = summarizeImport(importResult);
      imported = summary.imported;
      skipped = summary.skipped;
    }

    for (const row of rows) {
      if (row.symbol) symbolsToSync.add(row.symbol);
    }

    await ctx.api.storage.set(`${LAST_SYNC_PREFIX}${account.id}`, endDate);

    results.push({
      snapTradeAccountId: account.id,
      name: accountName(account),
      wealthfolioAccountId: wealthfolioId as string,
      created,
      fetched: activities.length,
      imported,
      skipped,
    });
  }

  if (symbolsToSync.size > 0) {
    onProgress('Syncing market prices for imported holdings…');
    try {
      await ctx.api.market.sync([...symbolsToSync], false);
    } catch (error) {
      ctx.api.logger.warn(`Market data sync failed: ${String(error)}`);
    }
  }

  onProgress('Refreshing portfolio…');
  await ctx.api.portfolio.update();

  return { accounts: results };
}

// Guards against overlapping syncs (manual button + background timer).
let syncInProgress = false;

/** Whether a sync is already running right now. */
export function isSyncRunning(): boolean {
  return syncInProgress;
}

/**
 * Runs a sync and records the timestamp for the background scheduler. Used by
 * both the background timer and the manual button so the two never run at the
 * same time. Returns null when a sync was already in progress.
 */
export async function runSyncWithGuard(
  ctx: AddonContext,
  onProgress: (message: string) => void,
): Promise<SyncResult | null> {
  if (syncInProgress) {
    return null;
  }
  syncInProgress = true;
  try {
    const result = await syncSnapTrade(ctx, onProgress);
    await ctx.api.storage.set(STORAGE_LAST_AUTO_SYNC, new Date().toISOString());
    return result;
  } finally {
    syncInProgress = false;
  }
}

/**
 * Background sync for the scheduler: quiet on success, logs (and toasts only
 * for real failures with credentials present) on error.
 */
export async function runBackgroundSync(
  ctx: AddonContext,
  onProgress: (message: string) => void,
): Promise<SyncResult | null> {
  try {
    const result = await runSyncWithGuard(ctx, onProgress);
    if (result) {
      const totalImported = result.accounts.reduce((sum, account) => sum + account.imported, 0);
      ctx.api.logger.info(
        `SnapTrade auto-sync: ${result.accounts.length} account(s), ${totalImported} activity/ies imported`,
      );
    }
    return result;
  } catch (error) {
    ctx.api.logger.error(`SnapTrade auto-sync failed: ${String(error)}`);
    ctx.api.toast.error(`SnapTrade auto-sync failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}
