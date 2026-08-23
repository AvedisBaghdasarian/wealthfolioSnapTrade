import { describe, expect, it, vi } from 'vitest';
import {
  accountSyncMode,
  estimateActivityCashFlow,
  mapActivity,
  mapCashBalances,
  mapPosition,
  syncSnapTrade,
} from './sync';
import type { SnapTradeAccount } from '../types/snaptrade';

describe('mapPosition', () => {
  it('maps a SnapTrade position to a Wealthfolio snapshot holding', () => {
    expect(
      mapPosition({
        instrument: {
          kind: 'stock',
          symbol: 'NVDA',
          raw_symbol: 'NVDA',
          description: 'NVIDIA Corporation',
          currency: 'USD',
          exchange: 'XNAS',
        },
        units: '12',
        cost_basis: '115',
        currency: 'USD',
      }),
    ).toEqual({
      symbol: 'NVDA',
      quantity: '12',
      currency: 'USD',
      averageCost: '115',
      exchangeMic: 'XNAS',
      instrumentType: 'stock',
      name: 'NVIDIA Corporation',
    });
  });

  it('falls back to quantity and raw symbol when needed', () => {
    expect(
      mapPosition({
        instrument: { raw_symbol: 'AAPL' },
        quantity: 5,
      }),
    ).toMatchObject({ symbol: 'AAPL', quantity: '5', currency: 'USD' });
  });

  it('skips positions without an instrument symbol or quantity', () => {
    expect(mapPosition({ instrument: { symbol: 'AAPL' } })).toBeNull();
    expect(mapPosition({ units: 2 })).toBeNull();
  });
});

describe('mapCashBalances', () => {
  it('maps each currency and preserves zero balances', () => {
    expect(
      mapCashBalances([
        { currency: { code: 'USD' }, cash: '12500' },
        { currency: { code: 'CAD' }, cash: 0 },
      ]),
    ).toEqual({ USD: '12500', CAD: '0' });
  });

  it('skips balances without a currency or cash value', () => {
    expect(
      mapCashBalances([
        { currency: { code: 'USD' } },
        { cash: 100 },
      ]),
    ).toEqual({});
  });
});

describe('transaction mode mapping', () => {
  it('uses transactions for bank and credit accounts, and optionally investments', () => {
    expect(accountSyncMode({ id: 'bank', account_category: 'DEPOSIT' }, false)).toBe('TRANSACTIONS');
    expect(accountSyncMode({ id: 'credit', account_category: 'LOC' }, false)).toBe('TRANSACTIONS');
    expect(accountSyncMode({ id: 'investment', account_category: 'INVESTMENT' }, false)).toBe('HOLDINGS');
    expect(accountSyncMode({ id: 'investment', account_category: 'INVESTMENT' }, true)).toBe('TRANSACTIONS');
  });

  it('maps transaction signs and asset metadata', () => {
    expect(
      mapActivity('account-1', {
        id: 'buy-1',
        type: 'BUY',
        units: '-2',
        price: '120',
        symbol: {
          symbol: 'NVDA',
          raw_symbol: 'NVDA',
          currency: { code: 'USD' },
          exchange: { mic_code: 'XNAS' },
        },
        trade_date: '2026-08-16',
      }),
    ).toMatchObject({
      activityType: 'BUY',
      quantity: 2,
      unitPrice: 120,
      symbol: 'NVDA',
      exchangeMic: 'XNAS',
    });
  });

  it('maps generic cash transfers by their broker sign', () => {
    expect(
      mapActivity('account-1', {
        id: 'transfer-1',
        type: 'TRANSFER',
        amount: '-250',
        trade_date: '2026-08-16',
      }),
    ).toMatchObject({ activityType: 'TRANSFER_OUT', amount: 250, symbol: '' });
  });

  it('maps common bank feed activity types', () => {
    expect(mapActivity('account-1', { id: 'credit', type: 'POSCREDIT', amount: 42 })).toMatchObject({
      activityType: 'DEPOSIT',
      amount: 42,
    });
    expect(mapActivity('account-1', { id: 'debit', type: 'POSDEBIT', amount: -18 })).toMatchObject({
      activityType: 'WITHDRAWAL',
      amount: 18,
    });
  });

  it('reconciles opening cash from the broker balance and activity flow', () => {
    expect(estimateActivityCashFlow({ id: 'credit', type: 'POSCREDIT', amount: 42 })).toBe(42);
    expect(estimateActivityCashFlow({ id: 'debit', type: 'POSDEBIT', amount: -18 })).toBe(-18);
  });
});

function createContext({
  existingAccounts = [],
  snapAccounts = [],
  positions = [],
  balances = [],
  holdings = [],
  activities = [],
  transactionMode = false,
}: {
  existingAccounts?: unknown[];
  snapAccounts?: SnapTradeAccount[];
  positions?: unknown[];
  balances?: unknown[];
  holdings?: unknown[];
  activities?: unknown[];
  transactionMode?: boolean;
}) {
  const create = vi.fn().mockResolvedValue({ id: 'wealthfolio-created' });
  const saveSnapshot = vi.fn().mockResolvedValue(undefined);
  const marketSync = vi.fn().mockResolvedValue(undefined);
  const portfolioUpdate = vi.fn().mockResolvedValue(undefined);
  const storageSet = vi.fn().mockResolvedValue(undefined);
  const request = vi.fn(async ({ url }: { url: string }) => {
    const path = new URL(url).pathname;
    const body =
      path === '/api/v1/accounts'
        ? snapAccounts
        : path.endsWith('/positions/all')
          ? { results: positions }
          : path.endsWith('/balances')
            ? balances
            : path.endsWith('/activities')
              ? { data: activities }
              : null;
    return { status: 200, headers: {}, body: JSON.stringify(body) };
  });

  return {
    ctx: {
      api: {
        secrets: { get: vi.fn().mockResolvedValue('test-secret') },
        storage: {
          get: vi.fn(async (key: string) => key === 'snaptrade.transactionMode' && transactionMode ? '1' : null),
          set: storageSet,
        },
        accounts: { getAll: vi.fn().mockResolvedValue(existingAccounts), create },
        snapshots: { save: saveSnapshot },
        activities: {
          getAll: vi.fn().mockResolvedValue([]),
          checkImport: vi.fn(async (rows) => rows),
          import: vi.fn(async (rows) => ({ summary: { imported: rows.length, skipped: 0, duplicates: 0 } })),
        },
        portfolio: {
          getHoldings: vi.fn().mockResolvedValue(holdings),
          update: portfolioUpdate,
        },
        market: { sync: marketSync },
        network: { request },
        logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
        toast: { error: vi.fn() },
      },
    } as any,
    create,
    saveSnapshot,
    marketSync,
    portfolioUpdate,
    storageSet,
    request,
  };
}

describe('syncSnapTrade holdings accounting', () => {
  it('creates a holdings account and saves positions plus cash without importing transactions', async () => {
    const snapAccount: SnapTradeAccount = {
      id: 'snap-1',
      name: 'Individual',
      institution_name: 'Sandbox',
      account_category: 'INVESTMENT',
      balance: { total: { amount: 12500, currency: 'USD' } },
    };
    const test = createContext({
      snapAccounts: [snapAccount],
      positions: [
        {
          instrument: { kind: 'stock', symbol: 'NVDA', currency: 'USD', exchange: 'XNAS' },
          units: '12',
          cost_basis: '115',
        },
        { instrument: {}, units: '1' },
      ],
      balances: [{ currency: { code: 'USD' }, cash: 12500 }],
      holdings: [{ instrument: { id: 'asset-nvda' } }],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());

    expect(test.create).toHaveBeenCalledWith(expect.objectContaining({
      trackingMode: 'HOLDINGS',
      provider: 'snaptrade',
      providerAccountId: 'snap-1',
    }));
    expect(test.saveSnapshot).toHaveBeenCalledWith(
      'wealthfolio-created',
      [expect.objectContaining({ symbol: 'NVDA', quantity: '12', averageCost: '115' })],
      { USD: '12500' },
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    );
    expect(test.marketSync).toHaveBeenCalledWith(['asset-nvda'], false);
    expect(test.portfolioUpdate).toHaveBeenCalledOnce();
    expect(result.accounts[0]).toMatchObject({ fetched: 2, imported: 1, skipped: 1 });
    expect(test.request).not.toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringContaining('/activities'),
    }));
  });

  it('reuses the mapped holdings account and skips paper accounts', async () => {
    const account: SnapTradeAccount = {
      id: 'snap-1',
      name: 'IRA',
      account_category: 'INVESTMENT',
      is_paper: false,
    };
    const paper: SnapTradeAccount = {
      id: 'paper-1',
      name: 'Paper',
      account_category: 'INVESTMENT',
      is_paper: true,
    };
    const existing = {
      id: 'wealthfolio-existing',
      provider: 'snaptrade',
      providerAccountId: 'snap-1',
      trackingMode: 'HOLDINGS',
    };
    const test = createContext({
      existingAccounts: [existing],
      snapAccounts: [account, paper],
      balances: [],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());

    expect(test.create).not.toHaveBeenCalled();
    expect(test.saveSnapshot).toHaveBeenCalledWith(
      'wealthfolio-existing',
      [],
      {},
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    );
    expect(result.accounts).toHaveLength(1);
  });

  it('routes bank accounts through transaction mode', async () => {
    const test = createContext({
      snapAccounts: [{ id: 'bank-1', name: 'Checking', account_category: 'DEPOSIT' }],
      transactionMode: false,
      activities: [{ id: 'deposit-1', type: 'DEPOSIT', amount: 500, trade_date: '2026-08-16' }],
      balances: [{ currency: { code: 'USD' }, cash: 1000 }],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());

    expect(test.create).toHaveBeenCalledWith(expect.objectContaining({
      accountType: 'CASH',
      trackingMode: 'TRANSACTIONS',
    }));
    expect(result.accounts[0]).toMatchObject({ mode: 'TRANSACTIONS', fetched: 1, imported: 1 });
  });
});
