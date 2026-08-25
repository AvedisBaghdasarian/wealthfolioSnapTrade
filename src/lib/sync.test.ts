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
  includeBanking,
}: {
  existingAccounts?: unknown[];
  snapAccounts?: SnapTradeAccount[];
  positions?: unknown[];
  balances?: unknown[];
  holdings?: unknown[];
  activities?: unknown[];
  transactionMode?: boolean;
  includeBanking?: boolean;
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

  const loggerWarn = vi.fn();
  const loggerInfo = vi.fn();
  const loggerError = vi.fn();

  return {
    ctx: {
      api: {
        secrets: { get: vi.fn().mockResolvedValue('test-secret') },
        storage: {
          get: vi.fn(async (key: string) => {
            if (key === 'snaptrade.transactionMode' && transactionMode) return '1';
            if (key === 'snaptrade.includeBanking' && includeBanking !== undefined) return includeBanking ? '1' : '0';
            return null;
          }),
          set: storageSet,
        },
        accounts: { getAll: vi.fn().mockResolvedValue(existingAccounts), create },
        snapshots: { save: saveSnapshot },
        activities: {
          getAll: vi.fn().mockResolvedValue([]),
          checkImport: vi.fn(async (rows) => rows),
          import: vi.fn(async (rows) => ({ summary: { imported: rows.length, skipped: 0, duplicates: 0 } })),
          delete: vi.fn().mockResolvedValue(undefined),
        },
        portfolio: {
          getHoldings: vi.fn().mockResolvedValue(holdings),
          update: portfolioUpdate,
        },
        market: { sync: marketSync },
        network: { request },
        logger: { warn: loggerWarn, info: loggerInfo, error: loggerError },
        toast: { error: vi.fn() },
      },
    } as any,
    create,
    saveSnapshot,
    marketSync,
    portfolioUpdate,
    storageSet,
    request,
    loggerWarn,
    loggerInfo,
    loggerError,
  };
}

describe('syncSnapTrade regression: provider-outage guard (unresolved instruments)', () => {
  const bankAccount: SnapTradeAccount = { id: 'bank-9', name: 'Checking', institution_name: 'Chase', account_category: 'DEPOSIT' };

  function ctxWithStoredActivities(stored: unknown[]) {
    const test = createContext({
      snapAccounts: [bankAccount],
      activities: [{ id: 'dep-1', type: 'DEPOSIT', amount: 100, trade_date: '2026-08-16' }],
      balances: [{ currency: { code: 'USD' }, cash: 4800.49 }],
    });
    // Server stored these rows WITHOUT a resolved asset (provider rate-limited)
    test.ctx.api.activities.getAll.mockResolvedValue(stored);
    return test;
  }

  it('logs loudly and does NOT advance the incremental cursor when instruments are unresolved', async () => {
    const test = ctxWithStoredActivities([
      { id: 'a1', activityType: 'BUY', assetId: '', assetSymbol: 'GME', quantity: 2, comment: 'buy', date: '2026-08-16' },
    ]);

    const result = await syncSnapTrade(test.ctx, vi.fn());

    expect(test.loggerError).toHaveBeenCalledWith(expect.stringContaining('no resolved instrument'));
    expect(test.loggerError).toHaveBeenCalledWith(expect.stringContaining('rate-limited'));
    expect(result.accounts).toHaveLength(1); // still reported, with the failure surfaced via logs
    // Cursor must NOT advance — next sync retries the same window
    const cursorWrite = test.storageSet.mock.calls.find(([key]) => key === 'snaptrade.lastActivity.bank-9');
    expect(cursorWrite).toBeUndefined();
  });

  it('advances the cursor normally when every activity has a resolved asset', async () => {
    const test = ctxWithStoredActivities([
      { id: 'a1', activityType: 'DEPOSIT', assetId: 'cash-usd', assetSymbol: 'USD', quantity: null, amount: 100, comment: '', date: '2026-08-16' },
      { id: 'a2', activityType: 'BUY', assetId: 'asset-gme', assetSymbol: 'GME', quantity: 2, comment: 'buy', date: '2026-08-16' },
    ]);

    await syncSnapTrade(test.ctx, vi.fn());

    expect(test.loggerError).not.toHaveBeenCalled();
    const cursorWrite = test.storageSet.mock.calls.find(([key]) => key === 'snaptrade.lastActivity.bank-9');
    expect(cursorWrite).toBeDefined();
  });

  it('removes stale seeds before re-seeding so an aborted sync cannot duplicate openings', async () => {
    const test = ctxWithStoredActivities([
      // leftover seeds from a previously aborted first-import
      { id: 'stale-seed-1', activityType: 'TRANSFER_IN', assetId: 'asset-gme', assetSymbol: 'GME', quantity: 5, comment: 'SnapTrade opening holdings balance', date: '2020-01-01' },
      { id: 'real-act', activityType: 'DEPOSIT', assetId: 'cash-usd', assetSymbol: 'USD', quantity: null, amount: 100, comment: '', date: '2026-08-16' },
    ]);

    await syncSnapTrade(test.ctx, vi.fn());

    expect(test.ctx.api.activities.delete).toHaveBeenCalledWith('stale-seed-1');
    expect(test.loggerError).not.toHaveBeenCalled(); // real act + re-seeds resolve fine
    const cursorWrite = test.storageSet.mock.calls.find(([key]) => key === 'snaptrade.lastActivity.bank-9');
    expect(cursorWrite).toBeDefined();
  });

  it('does not count cash-only rows or opening rows as unresolved', async () => {
    const test = ctxWithStoredActivities([
      // quantity-less cash rows and seeded rows never have assets by design
      { id: 'c1', activityType: 'WITHDRAWAL', assetId: '', assetSymbol: '', quantity: null, amount: 50, comment: '', date: '2026-08-16' },
      { id: 's1', activityType: 'TRANSFER_IN', assetId: '', assetSymbol: 'X', quantity: 3, comment: 'SnapTrade reconciliation adjustment', date: '2026-08-16' },
    ]);

    await syncSnapTrade(test.ctx, vi.fn());
    expect(test.loggerError).not.toHaveBeenCalled();
  });
});

describe('mapActivity regression: server-required import hints', () => {  it('snapTradeTypeToInstrumentType maps only valid InstrumentType values (ETF -> EQUITY)', async () => {
    const { snapTradeTypeToInstrumentType } = await import('./sync');
    const mk = (code: string) => ({ symbol: { type: { code } } } as any);
    // Wealthfolio InstrumentType enum has NO ETF variant (assets_model.rs) — funds are EQUITY.
    expect(snapTradeTypeToInstrumentType(mk('et'))).toBe('EQUITY');
    expect(snapTradeTypeToInstrumentType(mk('oef'))).toBe('EQUITY');
    expect(snapTradeTypeToInstrumentType(mk('cs'))).toBe('EQUITY');
    expect(snapTradeTypeToInstrumentType(mk('crypto'))).toBe('CRYPTO');
    expect(snapTradeTypeToInstrumentType(mk(''))).toBe('EQUITY'); // safe default, never invalid
  });

  it('every mapped symbol-bearing row carries quoteCcy and instrumentType (server import requirement)', async () => {
    const { mapActivity } = await import('./sync');
    for (const rawType of ['BUY', 'SELL', 'DIVIDEND', 'REI', 'STOCK_DIVIDEND', 'FEE', 'SPLIT']) {
      const row = mapActivity('acc', {
        id: `x-${rawType}`,
        type: rawType,
        units: 1,
        price: 10,
        trade_date: '2026-08-16',
        symbol: { symbol: 'AAPL', currency: { code: 'USD' }, exchange: { mic_code: 'XNAS' }, type: { code: rawType === 'STOCK_DIVIDEND' ? 'et' : 'cs' } },
      } as any);
      expect(row.instrumentType, rawType).toBeTruthy();
      expect(row.quoteCcy, rawType).toBe('USD');
    }
  });
});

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

  it('imports credit cards as CASH accounts (CREDIT_CARD type is excluded from Wealthfolio holdings)', async () => {
    const test = createContext({
      snapAccounts: [{ id: 'cc-1', name: 'Visa', account_category: 'LOC' }],
      activities: [
        { id: 'pos-1', type: 'POSDEBIT', amount: -42.5, trade_date: '2026-08-16' },
        { id: 'pay-1', type: 'POSCREDIT', amount: 200, trade_date: '2026-08-10' },
      ],
      balances: [{ currency: { code: 'USD' }, cash: -842.5 }],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());

    // accounts_constants.rs: Holdings purpose supports only SECURITIES|CASH|CRYPTO —
    // a CREDIT_CARD account can never reconcile, so LOC must map to CASH.
    expect(test.create).toHaveBeenCalledWith(expect.objectContaining({
      accountType: 'CASH',
      trackingMode: 'TRANSACTIONS',
    }));
    expect(result.accounts[0]).toMatchObject({ mode: 'TRANSACTIONS', fetched: 2, imported: 2 });
  });

  it('infers LOC for credit cards whose brokerage reports no account_category', async () => {
    const test = createContext({
      snapAccounts: [{ id: 'cc-2', name: 'Cash Rewards Card', raw_type: 'Credit Card', account_category: null }],
      activities: [{ id: 'pos-2', type: 'POSDEBIT', amount: -20, trade_date: '2026-08-16' }],
      balances: [{ currency: { code: 'USD' }, cash: -20 }],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());

    expect(test.loggerWarn).not.toHaveBeenCalledWith(expect.stringContaining('skipping account'));
    expect(test.create).toHaveBeenCalledWith(expect.objectContaining({
      accountType: 'CASH',
      trackingMode: 'TRANSACTIONS',
    }));
    expect(result.accounts).toHaveLength(1);
  });

  it('warns loudly about legacy CREDIT_CARD accounts that can never reconcile', async () => {
    const test = createContext({
      snapAccounts: [{ id: 'cc-legacy', name: 'Old Card', institution_name: 'Chase', account_category: 'LOC' }],
      existingAccounts: [{
        id: 'wf-legacy',
        name: 'Chase Old Card',
        accountType: 'CREDIT_CARD',
        trackingMode: 'TRANSACTIONS',
        provider: 'snaptrade',
        providerAccountId: 'cc-legacy',
      }],
      balances: [{ currency: { code: 'USD' }, cash: -100 }],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());

    expect(result.accounts).toHaveLength(1);
    expect(test.create).not.toHaveBeenCalled();
    expect(test.loggerError).toHaveBeenCalledWith(expect.stringContaining('never reconcile'));
    expect(test.loggerError).toHaveBeenCalledWith(expect.stringContaining('Delete the account'));
  });

  it('skips unclassifiable accounts loudly instead of silently', async () => {
    const test = createContext({
      snapAccounts: [{ id: 'mystery-1', name: 'Mystery', institution_name: 'Acme', account_category: null, raw_type: 'Something Else' }],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());
    expect(result.accounts).toHaveLength(0);
    expect(test.loggerWarn).toHaveBeenCalledWith(expect.stringContaining('no account_category'));
  });

  it('includeBanking=false skips bank and credit accounts with a log line', async () => {
    const test = createContext({
      snapAccounts: [
        { id: 'bank-2', name: 'Savings', account_category: 'DEPOSIT' },
        { id: 'cc-3', name: 'Card', account_category: 'LOC' },
        { id: 'inv-1', name: 'Brokerage', account_category: 'INVESTMENT' },
      ],
      includeBanking: false,
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());

    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({ snapTradeAccountId: 'inv-1' });
    expect(test.loggerInfo).toHaveBeenCalledWith(expect.stringContaining('include-banking is off'));
  });
});

describe('regression: brokerage account classification (Webull margin)', () => {
  it('infers INVESTMENT for raw types like "Individual Margin" instead of skipping', async () => {
    const test = createContext({
      snapAccounts: [{
        id: 'webull-1',
        name: 'Webull Individual Margin',
        institution_name: 'Webull',
        account_category: null,
        raw_type: 'Individual Margin',
      }],
      balances: [{ currency: { code: 'USD' }, cash: 500 }],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());

    expect(test.loggerWarn).not.toHaveBeenCalledWith(expect.stringContaining('no account_category'));
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({ mode: 'HOLDINGS' });
    expect(test.create).toHaveBeenCalledWith(expect.objectContaining({
      accountType: 'SECURITIES',
      trackingMode: 'HOLDINGS',
    }));
  });

  it('infers DEPOSIT for checking/savings raw types when banking is enabled', async () => {
    const test = createContext({
      snapAccounts: [{ id: 'chase-b', name: 'Total Checking', account_category: null, raw_type: 'CHECKING' }],
      activities: [{ id: 'd1', type: 'DEPOSIT', amount: 100, trade_date: '2026-08-16' }],
      balances: [{ currency: { code: 'USD' }, cash: 100 }],
    });

    const result = await syncSnapTrade(test.ctx, vi.fn());
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({ mode: 'TRANSACTIONS' });
  });
});

describe('regression: SnapTradeClient network hardening', () => {
  it('retries transport failures with backoff and logs each attempt', async () => {
    const { SnapTradeClient } = await import('./snapTradeClient');
    let calls = 0;
    const loggerWarn = vi.fn();
    const client = new SnapTradeClient({
      clientId: 'c',
      consumerKey: 'k',
      logger: { warn: loggerWarn },
      request: async () => {
        calls++;
        if (calls < 3) throw new Error('error sending request for url (https://api.snaptrade.com/...)');
        return { status: 200, headers: {}, body: JSON.stringify([]) };
      },
    });

    const accounts = await client.listAccounts();
    expect(accounts).toEqual([]);
    expect(calls).toBe(3);
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('attempt 1/3'));
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('connection-level failure'));
  }, 20_000);

  it('throws a contextual error naming the endpoint after exhausting retries', async () => {
    const { SnapTradeClient } = await import('./snapTradeClient');
    let calls = 0;
    const client = new SnapTradeClient({
      clientId: 'c',
      consumerKey: 'k',
      request: async () => {
        calls++;
        throw new Error('error sending request for url (https://api.snaptrade.com/...)');
      },
    });

    await expect(client.listActivities('acc-1', undefined, '2026-08-24')).rejects.toThrow(
      /SnapTrade network error for GET \/accounts\/acc-1\/activities after 3 attempts/,
    );
    expect(calls).toBe(3);
  }, 30_000);

  it('classifies unreadable success bodies and retries instead of crashing', async () => {
    const { SnapTradeClient } = await import('./snapTradeClient');
    let calls = 0;
    const loggerWarn = vi.fn();
    const client = new SnapTradeClient({
      clientId: 'c',
      consumerKey: 'k',
      logger: { warn: loggerWarn },
      request: async () => {
        calls++;
        if (calls === 1) return { status: 200, headers: {}, body: '<html>gateway timeout</html>' };
        return { status: 200, headers: {}, body: JSON.stringify({ data: [] }) };
      },
    });

    const result = await client.listActivities('acc-1');
    expect(result).toEqual([]);
    expect(calls).toBe(2);
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('unreadable body'));
  });

  it('still retries HTTP 429 with Retry-After and throws SnapTradeError when exhausted', async () => {
    const { SnapTradeClient, SnapTradeError } = await import('./snapTradeClient');
    let calls = 0;
    const client = new SnapTradeClient({
      clientId: 'c',
      consumerKey: 'k',
      request: async () => {
        calls++;
        return { status: 429, headers: { 'retry-after': '0' }, body: '' };
      },
    });

    await expect(client.listAccounts()).rejects.toBeInstanceOf(SnapTradeError);
    expect(calls).toBe(4); // initial + 3 retries
  }, 30_000);
});
