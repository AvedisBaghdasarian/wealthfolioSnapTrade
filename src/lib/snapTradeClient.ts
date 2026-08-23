import type { NetworkRequest, NetworkResponse } from '@wealthfolio/addon-sdk';
import type {
  SnapTradeAccount,
  SnapTradeActivity,
  SnapTradeBalance,
  SnapTradePosition,
} from '../types/snaptrade';
import { computeHmacSha256, stringifyOrdered } from './signer';

const API_BASE = 'https://api.snaptrade.com/api/v1';

export interface SnapTradeClientOptions {
  clientId: string;
  consumerKey: string;
  request: (request: NetworkRequest) => Promise<NetworkResponse>;
}

export class SnapTradeError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'SnapTradeError';
  }
}

export class SnapTradeClient {
  constructor(private readonly options: SnapTradeClientOptions) {}

  private buildQuery(extra: Record<string, string | undefined> = {}): string {
    const params = new URLSearchParams();
    params.set('clientId', this.options.clientId);
    params.set('timestamp', Math.floor(Date.now() / 1000).toString());
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) params.set(key, value);
    }
    return params.toString();
  }

  private async request<T>(
    path: string,
    query: string,
    body?: unknown,
    method: 'GET' | 'POST' = 'GET',
  ): Promise<T> {
    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const payload = {
        content: body ?? null,
        path: `/api/v1${path}`,
        query,
      };
      const signature = await computeHmacSha256(stringifyOrdered(payload), this.options.consumerKey);

      const response = await this.options.request({
        url: `${API_BASE}${path}?${query}`,
        method,
        headers: {
          Accept: 'application/json',
          Signature: signature,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      if (response.status === 429 && attempt < maxRetries) {
        const headerLookup = Object.fromEntries(
          Object.entries(response.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        const retryAfter = Number(headerLookup['retry-after'] ?? 0);
        const waitMs = retryAfter > 0 ? retryAfter * 1000 : Math.pow(2, attempt + 1) * 1000;
        // Try to parse "Expected available in N seconds" from body as fallback
        let extraWait = 0;
        try {
          const parsed = JSON.parse(response.body) as { detail?: string };
          const match = parsed.detail?.match(/(\d+)\s*seconds/i);
          if (match) extraWait = Number(match[1]) * 1000;
        } catch {
          // body not JSON — ignore
        }
        await new Promise((r) => setTimeout(r, Math.max(waitMs, extraWait)));
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        throw new SnapTradeError(
          `SnapTrade API error ${response.status}: ${response.body.slice(0, 500)}`,
          response.status,
        );
      }
      return response.body ? (JSON.parse(response.body) as T) : (null as T);
    }
    throw new SnapTradeError('SnapTrade API error: max retries exceeded', 429);
  }

  /** All brokerage accounts across all connections for the authenticated user. */
  listAccounts(): Promise<SnapTradeAccount[]> {
    return this.request<SnapTradeAccount[]>('/accounts', this.buildQuery());
  }

  listBalances(accountId: string): Promise<SnapTradeBalance[]> {
    return this.request<SnapTradeBalance[]>(`/accounts/${accountId}/balances`, this.buildQuery());
  }

  listPositions(accountId: string): Promise<{ results: SnapTradePosition[] }> {
    return this.request<{ results: SnapTradePosition[] }>(
      `/accounts/${accountId}/positions/all`,
      this.buildQuery(),
    );
  }

  async listActivities(
    accountId: string,
    startDate?: string,
    endDate?: string,
  ): Promise<SnapTradeActivity[]> {
    const activities: SnapTradeActivity[] = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      const { data } = await this.request<{ data: SnapTradeActivity[] }>(
        `/accounts/${accountId}/activities`,
        this.buildQuery({
          startDate,
          endDate,
          offset: offset.toString(),
          limit: pageSize.toString(),
        }),
      );
      activities.push(...data);
      if (data.length < pageSize) break;
    }
    return activities;
  }

}
