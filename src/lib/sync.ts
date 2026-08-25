import type {
  ActivityImport,
  AddonContext,
  SnapshotHoldingInput,
} from '@wealthfolio/addon-sdk';
import type {
  SnapTradeAccount,
  SnapTradeActivity,
  SnapTradeBalance,
  SnapTradePosition,
} from '../types/snaptrade';
import { SnapTradeClient } from './snapTradeClient';
import {
  balancesToRecord,
  buildOpeningActivities,
  buildTransactionLedger,
  cashDelta,
  driftExceeds,
  isOpeningActivity,
  OPENING_COMMENT_CASH,
  OPENING_COMMENT_HOLDINGS,
  openingCash,
  quantityDelta,
} from './reconcile';

export const SECRET_CLIENT_ID = 'snaptrade.clientId';
export const SECRET_CONSUMER_KEY = 'snaptrade.consumerKey';
export const STORAGE_MAPPING = 'snaptrade.accountMapping';
export const STORAGE_AUTO_SYNC_ENABLED = 'snaptrade.autoSyncEnabled';
export const STORAGE_AUTO_SYNC_INTERVAL = 'snaptrade.autoSyncIntervalMin';
export const STORAGE_LAST_AUTO_SYNC = 'snaptrade.lastAutoSync';
export const STORAGE_INCLUDE_PAPER = 'snaptrade.includePaper';
export const STORAGE_INCLUDE_BANKING = 'snaptrade.includeBanking';
export const STORAGE_TRANSACTION_MODE = 'snaptrade.transactionMode';
export const STORAGE_OPENING_PREFIX = 'snaptrade.opening.';
const LAST_ACTIVITY_PREFIX = 'snaptrade.lastActivity.';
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
  mode: 'HOLDINGS' | 'TRANSACTIONS';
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

export async function getTransactionMode(ctx: AddonContext): Promise<boolean> {
  return (await ctx.api.storage.get(STORAGE_TRANSACTION_MODE)) === '1';
}

export async function setTransactionMode(ctx: AddonContext, enabled: boolean): Promise<void> {
  await ctx.api.storage.set(STORAGE_TRANSACTION_MODE, enabled ? '1' : '0');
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

/** Track non-investment accounts (checking/savings = DEPOSIT, credit cards/LOC). */
export const DEFAULT_INCLUDE_BANKING = true;

export async function getIncludeBanking(ctx: AddonContext): Promise<boolean> {
  const raw = await ctx.api.storage.get(STORAGE_INCLUDE_BANKING);
  return raw === null ? DEFAULT_INCLUDE_BANKING : raw === '1';
}

export async function setIncludeBanking(ctx: AddonContext, include: boolean): Promise<void> {
  await ctx.api.storage.set(STORAGE_INCLUDE_BANKING, include ? '1' : '0');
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

function dateBefore(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

function openingLotKey(accountId: string, symbol: string): string {
  return `${STORAGE_OPENING_PREFIX}${accountId}.${symbol}`;
}

function openingCashKey(accountId: string, currency: string): string {
  return `${STORAGE_OPENING_PREFIX}${accountId}.cash.${currency}`;
}

function openingCashActivity(
  accountId: string,
  date: string,
  currency: string,
  amount: number,
): ActivityImport {
  return {
    accountId,
    currency,
    activityType: amount >= 0 ? 'DEPOSIT' : 'WITHDRAWAL',
    date,
    symbol: '',
    amount: Math.abs(amount),
    isValid: true,
    isDraft: false,
    comment: OPENING_COMMENT_CASH,
  };
}

function openingHoldingsActivity(
  accountId: string,
  date: string,
  symbol: string,
  quantity: number,
  unitPrice?: string,
): ActivityImport {
  const absQty = Math.abs(quantity);
  const isPositive = quantity > 0;
  return {
    accountId,
    currency: 'USD',
    activityType: isPositive ? 'TRANSFER_IN' : 'TRANSFER_OUT',
    date,
    symbol,
    quantity: absQty,
    unitPrice: unitPrice != null ? Number(unitPrice) : undefined,
    isValid: true,
    isDraft: false,
    comment: OPENING_COMMENT_HOLDINGS,
  };
}

export function accountSyncMode(
  account: SnapTradeAccount,
  transactionMode: boolean,
): 'HOLDINGS' | 'TRANSACTIONS' {
  return account.account_category === 'INVESTMENT' && !transactionMode
    ? 'HOLDINGS'
    : 'TRANSACTIONS';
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

export function mapCashBalances(balances: SnapTradeBalance[]): Record<string, string> {
  return Object.fromEntries(
    balances.flatMap((balance) => {
      const currency = balance.currency?.code;
      if (!currency || balance.cash == null) return [];
      return [[currency, String(balance.cash)]];
    }),
  );
}

export function estimateActivityCashFlow(activity: SnapTradeActivity): number {
  const type = (activity.type ?? '').toUpperCase();
  if (
    type.includes('ASSET_TRANSFER') ||
    type === 'REI' ||
    type === 'STOCK_DIVIDEND'
  ) {
    return 0;
  }
  const amount = numberValue(activity.amount);
  return amount ?? 0;
}

export function estimateImportedCashFlow(row: ActivityImport): number {
  const amount = numberValue(row.amount);
  const quantity = Math.abs(numberValue(row.quantity) ?? 0);
  const unitPrice = Math.abs(numberValue(row.unitPrice) ?? 0);
  const fee = Math.abs(numberValue(row.fee) ?? 0);

  switch (row.activityType) {
    case 'BUY':
      return -(quantity * unitPrice + fee);
    case 'SELL':
      return quantity * unitPrice - fee;
    case 'DEPOSIT':
    case 'DIVIDEND':
    case 'INTEREST':
    case 'CREDIT':
      return Math.abs(amount ?? 0);
    case 'WITHDRAWAL':
    case 'FEE':
    case 'TAX':
      return -Math.abs(amount ?? fee);
    case 'TRANSFER_IN':
    case 'TRANSFER_OUT': {
      // Cash transfers carry an amount; asset transfers carry a quantity and no
      // cash effect. mapActivity sets exactly one of the two.
      const transferAmount = numberValue(row.amount);
      if (transferAmount == null) return 0;
      const sign = row.activityType === 'TRANSFER_IN' ? 1 : -1;
      return sign * Math.abs(transferAmount);
    }
    default:
      return 0;
  }
}

function numberValue(value: number | string | null | undefined): number | undefined {
  if (value == null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse a split ratio from a broker description, e.g. "TSLA 3:1 forward split" -> 3,
 *  "AAPL 1-for-2 reverse split" -> 0.5. Returns null when no ratio can be determined. */
export function parseSplitRatio(description: string | null | undefined): number | null {
  const desc = (description ?? '').toUpperCase();
  if (!desc) return null;
  const colon = desc.match(/(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/);
  if (colon) {
    const a = Number(colon[1]);
    const b = Number(colon[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) return a / b;
  }
  const forMatch = desc.match(/(\d+(?:\.\d+)?)\s*-?\s*FOR\s*-?\s*(\d+(?:\.\d+)?)/);
  if (forMatch) {
    const a = Number(forMatch[1]);
    const b = Number(forMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) return a / b;
  }
  return null;
}

export interface SplitWarning {
  symbol: string;
  date: string;
  description: string;
}

/** Loud warnings for splits that could not be imported (unparsable ratio). Reset per sync run. */
export let SPLIT_WARNINGS: SplitWarning[] = [];
export function resetSplitWarnings(): void {
  SPLIT_WARNINGS = [];
}

/** Map SnapTrade symbol type codes to Wealthfolio instrument types.
 *  Required by the server to create assets that lack a resolved asset_id
 *  (crates/core/src/activities/activities_service.rs:4937).
 *  Only InstrumentType's enum values are valid here (assets_model.rs:48):
 *  EQUITY (stocks AND ETFs/funds), CRYPTO, FX, OPTION, METAL, BOND. */
export function snapTradeTypeToInstrumentType(activity: SnapTradeActivity): string {
  const code = (activity.symbol?.type?.code ?? '').toLowerCase();
  switch (code) {
    case 'crypto':
      return 'CRYPTO';
    default:
      // cs/ad/ps common+preferred stock, et/oef/cef ETFs and funds -> EQUITY
      return 'EQUITY';
  }
}

export function mapActivity(accountId: string, activity: SnapTradeActivity): ActivityImport {
  const type = (activity.type ?? '').toUpperCase();
  const symbol = activity.symbol?.symbol;
  const base: ActivityImport = {
    accountId,
    currency: activity.currency?.code ?? activity.symbol?.currency?.code ?? 'USD',
    activityType: 'UNKNOWN',
    date: (activity.trade_date ?? '').slice(0, 10),
    symbol: symbol ?? '',
    symbolName: activity.symbol?.description ?? undefined,
    exchangeMic: activity.symbol?.exchange?.mic_code ?? activity.symbol?.exchange?.code ?? undefined,
    quoteCcy: activity.symbol?.currency?.code ?? undefined,
    instrumentType: snapTradeTypeToInstrumentType(activity),
    providerSymbol: activity.symbol?.raw_symbol ?? undefined,
    comment: activity.description ?? undefined,
    isValid: true,
    isDraft: false,
  };
  const amount = numberValue(activity.amount);
  const units = numberValue(activity.units);
  const price = numberValue(activity.price);
  const absAmount = amount == null ? undefined : Math.abs(amount);
  const absUnits = units == null ? undefined : Math.abs(units);

  if (type === 'TRANSFER') {
    const outgoing = (units ?? amount ?? 0) < 0;
    return {
      ...base,
      activityType: outgoing ? 'TRANSFER_OUT' : 'TRANSFER_IN',
      amount: symbol ? undefined : absAmount,
      quantity: symbol ? absUnits : undefined,
      unitPrice: symbol ? price : undefined,
    };
  }

  switch (type) {
    case 'BUY':
    case 'PURCHASE':
      return { ...base, activityType: 'BUY', quantity: absUnits, unitPrice: price, fee: activity.fee };
    case 'SELL':
    case 'SALE':
      return { ...base, activityType: 'SELL', quantity: absUnits, unitPrice: price, fee: activity.fee };
    case 'DIVIDEND':
    case 'SUBSTITUTE_DIVIDEND':
    case 'DISTRIBUTION':
      return { ...base, activityType: 'DIVIDEND', amount: absAmount, fee: activity.fee };
    case 'REI':
      return { ...base, activityType: 'DIVIDEND', subtype: 'DRIP', amount: absAmount, quantity: absUnits, unitPrice: price };
    case 'RETURN_OF_CAPITAL':
      return { ...base, activityType: 'DIVIDEND', subtype: 'RETURN_OF_CAPITAL', amount: absAmount };
    case 'INTEREST':
      return { ...base, activityType: 'INTEREST', amount: absAmount };
    case 'CONTRIBUTION':
    case 'DEPOSIT':
    case 'POSCREDIT':
    case 'TRANSFER_IN':
    case 'INTERNAL_CASH_TRANSFER_IN':
      return { ...base, activityType: 'DEPOSIT', amount: absAmount };
    case 'WITHDRAWAL':
    case 'POSDEBIT':
    case 'ATMWITHDRAWAL':
    case 'TRANSFER_OUT':
    case 'INTERNAL_CASH_TRANSFER_OUT':
      return { ...base, activityType: 'WITHDRAWAL', amount: absAmount };
    case 'FEE':
    case 'INVEXPENSE':
      return { ...base, activityType: 'FEE', amount: absAmount };
    case 'TAX':
      return { ...base, activityType: 'TAX', amount: absAmount };
    case 'OTHER':
      return amount != null && amount >= 0
        ? { ...base, activityType: 'CREDIT', amount: absAmount }
        : { ...base, activityType: 'FEE', amount: absAmount };
    case 'REBATE':
      return { ...base, activityType: 'CREDIT', subtype: 'REBATE', amount: absAmount };
    case 'SPLIT':
    case 'REVERSE_SPLIT': {
      // Wealthfolio's handle_split multiplies lots by `amount` interpreted as a RATIO
      // (crates/core/.../corporate_actions.rs). SnapTrade sends `units` as a share delta,
      // which is NOT importable as a ratio — derive the true ratio from the description.
      const ratio = parseSplitRatio(activity.description);
      if (ratio == null || !Number.isFinite(ratio) || ratio <= 0) {
        // Unparsable: skip the split entirely rather than send a delta that would be
        // multiplied into holdings. Loudly surfaced via SPLIT_WARNINGS by the caller.
        SPLIT_WARNINGS.push({
          symbol: symbol ?? '',
          date: String(base.date ?? ''),
          description: activity.description ?? '',
        });
        return { ...base, activityType: 'UNKNOWN' };
      }
      const isReverse = type === 'REVERSE_SPLIT';
      return {
        ...base,
        activityType: 'SPLIT',
        subtype: isReverse ? 'REVERSE_SPLIT' : undefined,
        amount: ratio,
      };
    }
    case 'EXTERNAL_ASSET_TRANSFER_IN':
    case 'INTERNAL_ASSET_TRANSFER_IN':
      return { ...base, activityType: 'TRANSFER_IN', quantity: absUnits, unitPrice: price };
    case 'EXTERNAL_ASSET_TRANSFER_OUT':
    case 'INTERNAL_ASSET_TRANSFER_OUT':
      return { ...base, activityType: 'TRANSFER_OUT', quantity: absUnits, unitPrice: price };
    default:
      return base;
  }
}

async function findOrCreateAccount(
  ctx: AddonContext,
  account: SnapTradeAccount,
  mode: 'HOLDINGS' | 'TRANSACTIONS',
  existingAccounts: Awaited<ReturnType<AddonContext['api']['accounts']['getAll']>>,
  mapping: Record<string, string>,
): Promise<{ id: string; created: boolean }> {
  const mappedId = mapping[account.id];
  const mapped = mappedId ? existingAccounts.find((candidate) => candidate.id === mappedId) : undefined;
  const existing =
    mapped?.trackingMode === mode
      ? mapped
      : existingAccounts.find(
          (candidate) =>
            candidate.provider === 'snaptrade' &&
            candidate.providerAccountId === account.id &&
            candidate.trackingMode === mode,
        );
  if (existing) {
    if (mapping[account.id] !== existing.id) {
      mapping[account.id] = existing.id;
      await ctx.api.storage.set(STORAGE_MAPPING, JSON.stringify(mapping));
    }
    // Legacy accounts created as CREDIT_CARD never reconcile: Wealthfolio excludes
    // that type from the holdings pipeline entirely. We can't update account types
    // via the SDK — tell the user loudly how to fix it.
    if ((existing as any).accountType === 'CREDIT_CARD') {
      ctx.api.logger.error(
        `SnapTrade: account "${accountName(account)}" was created with type CREDIT_CARD, which Wealthfolio excludes from holdings calculations, so its balance can never reconcile. ` +
        `Delete the account "${accountName(account)}" in Wealthfolio settings and re-run the sync — it will be recreated as a cash account (negative balance = amount owed).`,
      );
    }
    return { id: existing.id, created: false };
  }

  const created = await ctx.api.accounts.create({
    name: accountName(account),
    currency: account.balance?.total?.currency ?? 'USD',
    // Credit cards (LOC) MUST be CASH, not CREDIT_CARD: Wealthfolio excludes
    // CREDIT_CARD accounts from the holdings/snapshot pipeline entirely
    // (accounts/accounts_constants.rs — Holdings purpose supports only
    // SECURITIES | CASH | CRYPTOCURRENCY), so a CREDIT_CARD account can never
    // reconcile. Negative cash = balance owed; the account name keeps it clear.
    accountType: account.account_category === 'DEPOSIT' || account.account_category === 'LOC' ? 'CASH' : 'SECURITIES',
    trackingMode: mode,
    provider: 'snaptrade',
    providerAccountId: account.id,
    isDefault: false,
    isActive: account.status !== 'closed',
  });
  mapping[account.id] = created.id;
  await ctx.api.storage.set(STORAGE_MAPPING, JSON.stringify(mapping));
  return { id: created.id, created: true };
}

export async function syncSnapTrade(ctx: AddonContext, onProgress: (message: string) => void): Promise<SyncResult> {
  const clientId = await ctx.api.secrets.get(SECRET_CLIENT_ID);
  const consumerKey = await ctx.api.secrets.get(SECRET_CONSUMER_KEY);
  if (!clientId || !consumerKey) throw new Error('SnapTrade credentials are not set. Enter your Personal API key first.');
  resetSplitWarnings();
  const client = new SnapTradeClient({
    clientId,
    consumerKey,
    request: (request) => ctx.api.network.request(request),
    logger: ctx.api.logger,
  });
  const transactionMode = await getTransactionMode(ctx);
  onProgress('Fetching accounts from SnapTrade…');
  const snapAccounts = await client.listAccounts();
  const existingAccounts = await ctx.api.accounts.getAll();
  const rawMapping = await ctx.api.storage.get(STORAGE_MAPPING);
  const mapping: Record<string, string> = rawMapping ? JSON.parse(rawMapping) : {};
  const includePaper = await getIncludePaper(ctx);
  const includeBanking = await getIncludeBanking(ctx);
  const snapshotDate = localCalendarDate();
  const results: AccountSyncResult[] = [];
  const accountIds = new Set<string>();

  for (const account of snapAccounts) {
    const label = `${account.institution_name ?? 'SnapTrade'} ${account.name ?? account.number ?? account.id}`;
    if (account.is_paper && !includePaper) {
      ctx.api.logger.info(`SnapTrade: skipping paper account "${label}" (include-paper is off)`);
      continue;
    }
    // SnapTrade's account_category can be null at some brokerages (Chase, Webull…).
    // Infer from the raw type/name instead of silently dropping the account.
    let category = account.account_category;
    if (!category) {
      const descriptive = `${account.raw_type ?? ''} ${account.name ?? ''}`.toLowerCase();
      if (/credit|card/.test(descriptive)) category = 'LOC';
      else if (/margin|brokerage|invest|ira|roth|401k|403b|trade|individual|joint/.test(descriptive)) {
        // e.g. Webull "Individual Margin", "Brokerage", "Roth IRA" — investment accounts
        category = 'INVESTMENT';
      } else if (includeBanking && /checking|saving|deposit|bank/.test(descriptive)) {
        category = 'DEPOSIT';
      }
    }
    if (!category) {
      ctx.api.logger.warn(
        `SnapTrade: skipping account "${label}" — brokerage reports no account_category ` +
        `(raw_type: ${account.raw_type ?? 'none'}). If this is a bank/credit account, it cannot be classified.`,
      );
      continue;
    }
    if ((category === 'DEPOSIT' || category === 'LOC') && !includeBanking) {
      ctx.api.logger.info(`SnapTrade: skipping bank/credit account "${label}" (include-banking is off)`);
      continue;
    }
    const effectiveAccount: SnapTradeAccount = category === account.account_category
      ? account
      : { ...account, account_category: category };
    const mode = accountSyncMode(effectiveAccount, transactionMode);
    const { id, created } = await findOrCreateAccount(ctx, effectiveAccount, mode, existingAccounts, mapping);
    if (mode === 'HOLDINGS') {
      onProgress(`Fetching holdings for ${accountName(account)}…`);
      const [{ results: positions }, balances] = await Promise.all([
        client.listPositions(account.id),
        client.listBalances(account.id),
      ]);
      const holdings = positions.map(mapPosition).filter((holding): holding is SnapshotHoldingInput => holding !== null);
      await ctx.api.snapshots.save(id, holdings, mapCashBalances(balances), snapshotDate);
      results.push({ snapTradeAccountId: account.id, name: accountName(account), wealthfolioAccountId: id, created, fetched: positions.length, imported: holdings.length, skipped: positions.length - holdings.length, mode });
    } else {
      const lastActivity = await ctx.api.storage.get(`${LAST_ACTIVITY_PREFIX}${account.id}`);
      const isFirstImport = !lastActivity;
      onProgress(`Importing transactions for ${accountName(account)}…`);
      const activities = await client.listActivities(account.id, lastActivity ?? undefined, snapshotDate);
      const rows = activities.filter((activity) => (activity.trade_date ?? '').slice(0, 10)).map((activity) => mapActivity(id, activity));

      // Seed opening lots/cash only on first import: solve backwards from the
      // snapshot through the (split-aware) ledger, then replay forwards.
      if (isFirstImport) {
        const [{ results: positions }, balances] = await Promise.all([
          client.listPositions(account.id),
          client.listBalances(account.id),
        ]);
        const targetHoldings = positions.map(mapPosition).filter((h): h is SnapshotHoldingInput => h !== null);
        // Build per-symbol cost map for opening lots
        const costBySymbol = new Map<string, string>();
        for (const h of targetHoldings) if (h.averageCost) costBySymbol.set(h.symbol, h.averageCost);
        const targetCash = balancesToRecord(balances);

        const datedRows = rows;
        const openingCashMap = openingCash(targetCash, datedRows);

        // Opening date is day-before earliest real activity; corrections land on the
        // snapshot date (after all imported history) so the engine applies them.
        const firstActivityDate = activities
          .map((a) => (a.trade_date ?? '').slice(0, 10))
          .filter(Boolean)
          .sort()[0];
        const openingDate = dateBefore(firstActivityDate ?? snapshotDate);

        const { seedRows, warnings } = buildTransactionLedger(
          id,
          datedRows,
          targetHoldings,
          openingDate,
          snapshotDate,
          costBySymbol,
        );
        const cashRows = buildOpeningActivities(id, openingDate, new Map(), openingCashMap, costBySymbol);
        const seedAll = [...cashRows, ...seedRows];

        // A previous sync may have aborted mid-import (unresolved instruments) leaving
        // stale seeds behind — remove them so re-seeding cannot duplicate.
        const staleSeeds = await ctx.api.activities.getAll(id);
        for (const act of staleSeeds) {
          if (!isOpeningActivity((act as any).comment)) continue;
          try { await (ctx.api.activities as any).delete?.((act as any).id); } catch {}
        }

        // Loud logging: forced corrections and skipped splits must never be silent.
        for (const warning of warnings) ctx.api.logger.warn(`SnapTrade reconcile: ${warning}`);
        for (const splitWarning of SPLIT_WARNINGS) {
          ctx.api.logger.warn(
            `SnapTrade reconcile: unparsable split ratio for ${splitWarning.symbol} on ${splitWarning.date} ("${splitWarning.description}") — split not imported`,
          );
        }

        const openingQtyForStorage = new Map<string, number>();
        for (const row of seedRows) {
          if (row.comment !== OPENING_COMMENT_HOLDINGS || !row.symbol) continue;
          const qty = Number(row.quantity ?? 0);
          openingQtyForStorage.set(row.activityType === 'TRANSFER_IN' ? row.symbol : row.symbol, qty * (row.activityType === 'TRANSFER_IN' ? 1 : -1));
        }
        if (seedAll.length > 0) {
          for (const [sym, qty] of openingQtyForStorage) await ctx.api.storage.set(openingLotKey(id, sym), String(qty));
          for (const [ccy, amt] of openingCashMap) await ctx.api.storage.set(openingCashKey(id, ccy), String(amt));

          const checkedSeeds = await ctx.api.activities.checkImport(seedAll);
          const validSeeds = checkedSeeds.filter((r) => r.isValid);
          if (validSeeds.length > 0) await ctx.api.activities.import(validSeeds);
        }
      }

      let imported = 0;
      let skipped = 0;
      let unresolvedAssets = 0;
      if (rows.length > 0) {
        const checked = await ctx.api.activities.checkImport(rows);
        const validRows = checked.filter((row) => row.isValid);
        const result = await ctx.api.activities.import(validRows);
        imported = result.summary.imported ?? 0;
        skipped = checked.length - validRows.length + (result.summary.skipped ?? 0) + (result.summary.duplicates ?? 0);

        // Verify every symbol-bearing activity actually got a linked asset.
        // When the server's market-data provider is rate-limited/degraded, import
        // succeeds but silently stores activities without an asset — the lot engine
        // then hard-fails and holdings collapse to zero. Detect it loudly and do NOT
        // advance the incremental cursor so the next sync retries the same window.
        const stored = await ctx.api.activities.getAll(id);
        unresolvedAssets = stored.filter(
          (a: any) => !a.assetId && a.quantity != null && a.quantity !== '' && Number(a.quantity) !== 0 && !isOpeningActivity(a.comment),
        ).length;
        if (unresolvedAssets > 0) {
          ctx.api.logger.error(
            `SnapTrade: ${unresolvedAssets} imported activity/ies for ${accountName(account)} have no resolved instrument — holdings cannot be calculated. ` +
            `The market-data provider may be rate-limited or down; retry the sync later. Incremental cursor NOT advanced.`,
          );
          results.push({ snapTradeAccountId: account.id, name: accountName(account), wealthfolioAccountId: id, created, fetched: activities.length, imported, skipped, mode });
          accountIds.add(id);
          continue;
        }
      }

      // Subsequent syncs: drift check — compare current holdings-derived state vs SnapTrade snapshot.
      // If holdings/cash differ by >0.5%, recompute opening and patch.
      if (!isFirstImport) {
        const balances = await client.listBalances(account.id);
        const { results: positions } = await client.listPositions(account.id);
        const targetHoldings = positions.map(mapPosition).filter((h): h is SnapshotHoldingInput => h !== null);
        const targetCash = balancesToRecord(balances);

        // Current derived holdings from Wealthfolio
        const currentHoldings = await ctx.api.portfolio.getHoldings(id);
        const currentQtyBySymbol = new Map<string, number>();
        for (const h of currentHoldings) {
          // Only security lots contribute to quantity delta; cash excluded
          const sym = (h.instrument as any)?.symbol as string | undefined;
          if (!sym) continue;
          const ht = (h as any).holdingType;
          if (ht === 'Cash' || ht === 'cash') continue;
          currentQtyBySymbol.set(sym, (currentQtyBySymbol.get(sym) ?? 0) + Number((h as any).quantity ?? 0));
        }
        // Current cash from cash holdings (same snapshot data the valuations use;
        // portfolio.getLatestValuations is not in the addon's permission set).
        const currentCashByCcy = new Map<string, number>();
        for (const h of currentHoldings) {
          const ht = (h as any).holdingType;
          if (ht !== 'Cash' && ht !== 'cash') continue;
          const ccy = ((h.instrument as any)?.symbol ?? (h as any).localCurrency ?? 'USD').toUpperCase();
          currentCashByCcy.set(ccy, (currentCashByCcy.get(ccy) ?? 0) + Number((h as any).quantity ?? 0));
        }

        const targetQtyBySymbol = new Map<string, number>();
        for (const h of targetHoldings) targetQtyBySymbol.set(h.symbol, (targetQtyBySymbol.get(h.symbol) ?? 0) + Number(h.quantity));
        const targetCashByCcy = new Map<string, number>();
        for (const [ccy, str] of Object.entries(targetCash)) targetCashByCcy.set(ccy.toUpperCase(), Number(str));

        if (driftExceeds(currentQtyBySymbol, targetQtyBySymbol, currentCashByCcy, targetCashByCcy, 0.005)) {
          // Drift detected: rebuild the ENTIRE seed ledger (openings + corrections)
          // from full server-side activity history so holdings converge on the
          // snapshot exactly. Never silent — every correction is logged loudly.
          const allActs = await ctx.api.activities.getAll(id);
          const toDate = (v: unknown): string => {
            const s = v instanceof Date ? v.toISOString() : String(v ?? '');
            return s.slice(0, 10);
          };
          const realRows: ActivityImport[] = allActs
            .filter((a: any) => !isOpeningActivity((a as any).comment))
            .map((a: any) => ({
              accountId: id,
              activityType: a.activityType,
              subtype: a.subtype ?? undefined,
              symbol: (a.assetSymbol ?? a.symbol ?? '') || '',
              quantity: a.quantity != null && a.quantity !== '' ? Number(a.quantity) : undefined,
              amount: a.amount != null && a.amount !== '' ? Number(a.amount) : undefined,
              unitPrice: a.unitPrice != null && a.unitPrice !== '' ? Number(a.unitPrice) : undefined,
              currency: a.currency ?? 'USD',
              date: toDate(a.date),
              isValid: true,
              isDraft: false,
            }))
            .filter((r: ActivityImport) => r.date);

          // Remove ALL previously seeded rows (openings + old corrections)
          for (const act of allActs) {
            if (!isOpeningActivity((act as any).comment)) continue;
            try { await (ctx.api.activities as any).delete?.((act as any).id); } catch {}
          }

          const costBySymbol = new Map<string, string>();
          for (const h of targetHoldings) if (h.averageCost) costBySymbol.set(h.symbol, h.averageCost);
          const earliestReal = realRows.map((r) => String(r.date)).sort()[0] ?? snapshotDate;
          const openingDate = dateBefore(earliestReal);
          const { seedRows, warnings } = buildTransactionLedger(
            id,
            realRows,
            targetHoldings,
            openingDate,
            snapshotDate,
            costBySymbol,
          );
          for (const warning of warnings) ctx.api.logger.warn(`SnapTrade drift-repair: ${warning}`);

          const openingCashMap = openingCash(balancesToRecord(balances), realRows);
          const cashRows = buildOpeningActivities(id, openingDate, new Map(), openingCashMap, costBySymbol);
          const seedAll = [...cashRows, ...seedRows];

          if (seedAll.length > 0) {
            const checkedSeeds = await ctx.api.activities.checkImport(seedAll);
            const validSeeds = checkedSeeds.filter((r) => r.isValid);
            if (validSeeds.length > 0) await ctx.api.activities.import(validSeeds);
          }
          for (const row of seedRows) {
            if (!row.symbol) continue;
            const sign = row.activityType === 'TRANSFER_IN' ? 1 : -1;
            await ctx.api.storage.set(openingLotKey(id, row.symbol), String(sign * Number(row.quantity ?? 0)));
          }
          for (const [ccy, amt] of openingCashMap) await ctx.api.storage.set(openingCashKey(id, ccy), String(amt));
        }
      }

      await ctx.api.storage.set(`${LAST_ACTIVITY_PREFIX}${account.id}`, snapshotDate);
      results.push({ snapTradeAccountId: account.id, name: accountName(account), wealthfolioAccountId: id, created, fetched: activities.length, imported, skipped, mode });
    }
    accountIds.add(id);
  }

  const assetIds = new Set<string>();
  for (const accountId of accountIds) {
    for (const holding of await ctx.api.portfolio.getHoldings(accountId)) {
      if (holding.instrument?.id) assetIds.add(holding.instrument.id);
    }
  }
  if (assetIds.size > 0) {
    onProgress('Syncing market prices…');
    try { await ctx.api.market.sync([...assetIds], false); } catch (error) { ctx.api.logger.warn(`Market data sync failed: ${String(error)}`); }
  }
  await ctx.api.portfolio.update();
  return { accounts: results };
}

let syncInProgress = false;
export function isSyncRunning(): boolean { return syncInProgress; }

export async function runSyncWithGuard(ctx: AddonContext, onProgress: (message: string) => void): Promise<SyncResult | null> {
  if (syncInProgress) return null;
  syncInProgress = true;
  try {
    const result = await syncSnapTrade(ctx, onProgress);
    await ctx.api.storage.set(STORAGE_LAST_AUTO_SYNC, new Date().toISOString());
    return result;
  } finally { syncInProgress = false; }
}

export async function runBackgroundSync(ctx: AddonContext, onProgress: (message: string) => void): Promise<SyncResult | null> {
  try {
    const result = await runSyncWithGuard(ctx, onProgress);
    if (result) ctx.api.logger.info(`SnapTrade auto-sync: ${result.accounts.length} account(s) synced`);
    return result;
  } catch (error) {
    ctx.api.logger.error(`SnapTrade auto-sync failed: ${String(error)}`);
    ctx.api.toast.error(`SnapTrade auto-sync failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}
