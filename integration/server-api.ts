import type {
  Account,
  AccountValuation,
  ActivityDetails,
  ActivityImport,
  Holding,
  HoldingType,
  ImportActivitiesResult,
  HostAPI,
} from '@wealthfolio/addon-sdk';

const API_PREFIX = '/api/v1';

export class ServerAPI implements HostAPI {
  // Inspection helpers — read server-derived balances/holdings/activities
  // via the same HTTP API the UI uses. Never touches the DB directly.
  diagnostic: {
    holdsByAccount: (accountId: string) => Promise<{ symbol: string; quantity: number }[]>;
    latestValuation: (accountId: string) => Promise<AccountValuation | null>;
    // CurrentValuationResponse is defined in frontend types, not SDK; define locally.
    currentValuation: (accountId: string) => Promise<{ summary: unknown; accounts: unknown[] } | null>;
  };

  constructor(
    private readonly baseUrl: string,
    private readonly addonId: string,
  ) {
    this.diagnostic = {
      holdsByAccount: async (accountId: string) => {
        const raw = await this.request<Holding[]>(`/holdings?accountId=${encodeURIComponent(accountId)}`);
        return raw.map((h) => ({
          symbol: (h.instrument as any)?.symbol ?? `asset:${(h.instrument as any)?.id ?? '?'}`,
          quantity: Number((h as any).quantity),
        }));
      },
      latestValuation: async (accountId: string) => {
        const rows = await this.request<AccountValuation[]>(`/valuations/latest?accountIds[]=${encodeURIComponent(accountId)}`);
        return rows[0] ?? null;
      },
      currentValuation: async (accountId: string) => {
        return this.request<{ summary: unknown; accounts: unknown[] } | null>(
          '/valuations/current/query',
          {
            method: 'POST',
            body: JSON.stringify({ filter: { type: 'account', accountId }, includeAccounts: true }),
          },
        );
      },
    };
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${API_PREFIX}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Wealthfolio API ${init?.method ?? 'GET'} ${path} → ${response.status}: ${body}`);
    }
    if (response.status === 204 || response.status === 202) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  accounts = {
    getAll: async (): Promise<Account[]> => {
      return this.request<Account[]>('/accounts');
    },
    create: async (account: unknown): Promise<Account> => {
      return this.request<Account>('/accounts', { method: 'POST', body: JSON.stringify(account) });
    },
    delete: async (accountId: string): Promise<void> => {
      return this.request<void>(`/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
    },
  };

  portfolio = {
    getHoldings: async (accountId: string): Promise<Holding[]> => {
      const params = new URLSearchParams({ accountId });
      return this.request<Holding[]>(`/holdings?${params.toString()}`);
    },
    getHolding: async (): Promise<Holding | null> => {
      throw new Error('not implemented');
    },
    update: async (): Promise<void> => {
      return this.request<void>('/portfolio/update', { method: 'POST', body: '{}' });
    },
    recalculate: async (): Promise<void> => {
      return this.request<void>('/portfolio/recalculate', { method: 'POST', body: '{}' });
    },
    getIncomeSummary: async () => [],
    getHistoricalValuations: async () => [],
    getLatestValuations: async () => [],
  };

  activities = {
    getAll: async (accountId?: string): Promise<ActivityDetails[]> => {
      const filters = accountId ? { accountIds: [accountId] } : {};
      const response = await this.request<{ data: ActivityDetails[] }>('/activities/search', {
        method: 'POST',
        body: JSON.stringify({
          page: 0,
          pageSize: Number.MAX_SAFE_INTEGER,
          accountIdFilter: accountId ? [accountId] : undefined,
          assetIdKeyword: undefined,
          sort: { id: 'date', desc: true },
          needsReviewFilter: undefined,
          dateFrom: undefined,
          dateTo: undefined,
          instrumentTypeFilter: undefined,
          activityIdFilter: undefined,
        }),
      });
      return response.data;
    },
    search: async () => {
      throw new Error('not implemented');
    },
    create: async () => {
      throw new Error('not implemented');
    },
    update: async () => {
      throw new Error('not implemented');
    },
    saveMany: async () => {
      throw new Error('not implemented');
    },
    delete: async (activityId: string): Promise<void> => {
      return this.request<void>(`/activities/${encodeURIComponent(activityId)}`, {
        method: 'DELETE',
      });
    },
    import: async (activities: ActivityImport[]): Promise<ImportActivitiesResult> => {
      return this.request<ImportActivitiesResult>('/activities/import', {
        method: 'POST',
        body: JSON.stringify({ activities }),
      });
    },
    checkImport: async (activities: ActivityImport[]): Promise<ActivityImport[]> => {
      return this.request<ActivityImport[]>('/activities/import/check', {
        method: 'POST',
        body: JSON.stringify({ activities }),
      });
    },
    getImportMapping: async () => {
      throw new Error('not implemented');
    },
    saveImportMapping: async () => {
      throw new Error('not implemented');
    },
  };

  market = {
    searchTicker: async () => [],
    syncHistory: async (): Promise<void> => {
      throw new Error('not implemented');
    },
    sync: async (assetIds: string[], refetchAll: boolean): Promise<void> => {
      return this.request<void>('/market-data/sync', {
        method: 'POST',
        body: JSON.stringify({ assetIds, refetchAll }),
      });
    },
    getProviders: async () => [],
    fetchDividends: async () => [],
  };

  assets = {
    getProfile: async () => {
      throw new Error('not implemented');
    },
    updateProfile: async () => {
      throw new Error('not implemented');
    },
    updateQuoteMode: async () => {
      throw new Error('not implemented');
    },
  };

  quotes = {
    update: async (): Promise<void> => {
      throw new Error('not implemented');
    },
    getHistory: async () => {
      throw new Error('not implemented');
    },
  };

  performance = {
    calculateHistory: async () => {
      throw new Error('not implemented');
    },
    calculateSummary: async () => {
      throw new Error('not implemented');
    },
    calculateAccountsSimple: async () => {
      throw new Error('not implemented');
    },
  };

  exchangeRates = {
    getAll: async () => [],
    update: async () => {
      throw new Error('not implemented');
    },
    add: async () => {
      throw new Error('not implemented');
    },
  };

  contributionLimits = {
    getAll: async () => [],
    create: async () => {
      throw new Error('not implemented');
    },
    update: async () => {
      throw new Error('not implemented');
    },
    calculateDeposits: async () => {
      throw new Error('not implemented');
    },
  };

  goals = {
    getAll: async () => [],
    create: async () => {
      throw new Error('not implemented');
    },
    update: async () => {
      throw new Error('not implemented');
    },
    getFunding: async () => [],
    getAllocations: async () => [],
    saveFunding: async () => [],
    updateAllocations: async () => {
      throw new Error('not implemented');
    },
  };

  settings = {
    get: async () => {
      throw new Error('not implemented');
    },
    update: async () => {
      throw new Error('not implemented');
    },
    backupDatabase: async () => {
      throw new Error('not implemented');
    },
  };

  files = {
    openCsvDialog: async () => null,
    openSaveDialog: async () => {
      throw new Error('not implemented');
    },
  };

  snapshots = {
    getAll: async () => {
      throw new Error('not implemented');
    },
    getByDate: async () => {
      throw new Error('not implemented');
    },
    save: async (
      accountId: string,
      holdings: unknown[],
      cashBalances: Record<string, string>,
      snapshotDate?: string,
    ): Promise<void> => {
      return this.request<void>('/snapshots', {
        method: 'POST',
        body: JSON.stringify({ accountId, holdings, cashBalances, snapshotDate }),
      });
    },
    checkImport: async () => {
      throw new Error('not implemented');
    },
    importSnapshots: async () => {
      throw new Error('not implemented');
    },
    delete: async (): Promise<void> => {
      throw new Error('not implemented');
    },
  };

  secrets = {
    set: async (key: string, value: string): Promise<void> => {
      return this.request<void>(`/addons/${this.addonId}/secrets`, {
        method: 'POST',
        body: JSON.stringify({ key, secret: value }),
      });
    },
    get: async (key: string): Promise<string | null> => {
      const params = new URLSearchParams({ key });
      return this.request<string | null>(`/addons/${this.addonId}/secrets?${params.toString()}`);
    },
    delete: async (key: string): Promise<void> => {
      const params = new URLSearchParams({ key });
      return this.request<void>(`/addons/${this.addonId}/secrets?${params.toString()}`, {
        method: 'DELETE',
      });
    },
  };

  storage = {
    get: async (key: string): Promise<string | null> => {
      return this.request<string | null>(`/addons/storage/${this.addonId}/${encodeURIComponent(key)}`);
    },
    set: async (key: string, value: string): Promise<void> => {
      return this.request<void>(`/addons/storage/${this.addonId}/${encodeURIComponent(key)}`, {
        method: 'PUT',
        body: JSON.stringify({ value }),
      });
    },
    delete: async (key: string): Promise<void> => {
      return this.request<void>(`/addons/storage/${this.addonId}/${encodeURIComponent(key)}`, {
        method: 'DELETE',
      });
    },
  };

  logger = {
    error: (message: string) => console.error(message),
    info: (message: string) => console.log(message),
    warn: (message: string) => console.warn(message),
    trace: (message: string) => console.log(message),
    debug: (message: string) => console.log(message),
  };

  events = {
    import: {
      onDropHover: async () => () => {},
      onDrop: async () => () => {},
      onDropCancelled: async () => () => {},
    },
    portfolio: {
      onUpdateStart: async () => () => {},
      onUpdateComplete: async () => () => {},
      onUpdateError: async () => () => {},
    },
    market: {
      onSyncStart: async () => () => {},
      onSyncComplete: async () => () => {},
    },
  };

  navigation = {
    navigate: async (): Promise<void> => {
      throw new Error('not implemented');
    },
  };

  toast = {
    success: (message: string) => console.log(message),
    error: (message: string) => console.error(message),
    warning: (message: string) => console.warn(message),
    info: (message: string) => console.log(message),
  };

  query = {
    getClient: () => undefined,
    invalidateQueries: () => {},
    refetchQueries: () => {},
  };

  network = {
    request: async (request: {
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }): Promise<{ status: number; headers: Record<string, string>; body: string }> => {
      // Direct fetch to SnapTrade — no server proxy. SnapTradeClient already
      // computes the signed Signature header; we just forward the request verbatim.
      const response = await fetch(request.url, {
        method: request.method ?? 'GET',
        headers: request.headers,
        body: request.body,
      });
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: await response.text(),
      };
    },
  };
}
