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
  /** Optional logger for transport diagnostics (attempt failures, backoff). */
  logger?: { warn: (message: string) => void };
}

const MAX_TRANSPORT_RETRIES = 3;
const MAX_HTTP_RETRIES = 3;

export class SnapTradeError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'SnapTradeError';
  }
}

/** Transport-level failure (connection refused, DNS, timeout, unreadable body). */
export class SnapTradeTransportError extends Error {
  constructor(
    message: string,
    public readonly cause: unknown,
  ) {
    super(message);
    this.name = 'SnapTradeTransportError';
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

  private describeFailure(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    // The Tauri host strips underlying causes; classify the two shapes we see in
    // the wild so logs hint at connectivity vs a bad/unreadable response.
    if (raw.includes('error sending request')) return `${raw} (connection-level failure: DNS/TCP/timeout)`;
    if (raw.includes('decoding response body')) return `${raw} (response arrived but was unreadable — truncated/HTML/encoding)`;
    return raw;
  }

  private async request<T>(
    path: string,
    query: string,
    body?: unknown,
    method: 'GET' | 'POST' = 'GET',
  ): Promise<T> {
    const maxHttpRetries = MAX_HTTP_RETRIES;
    let httpRetries = 0;
    let lastTransportError: unknown;
    for (let attempt = 0; ; attempt++) {
      const payload = {
        content: body ?? null,
        path: `/api/v1${path}`,
        query,
      };
      const signature = await computeHmacSha256(stringifyOrdered(payload), this.options.consumerKey);

      const requestStart = Date.now();
      let response: NetworkResponse;
      try {
        response = await this.options.request({
          url: `${API_BASE}${path}?${query}`,
          method,
          headers: {
            Accept: 'application/json',
            Signature: signature,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
        // Transport-level failure (the host threw before returning a response).
        lastTransportError = error;
        const waitMs = 2 ** (attempt + 1) * 1000;
        const detail = this.describeFailure(error);
        if (attempt < MAX_TRANSPORT_RETRIES - 1) {
          this.options.logger?.warn(
            `SnapTrade: ${method} ${path}${query ? ` (${new URLSearchParams(query).get('offset') ?? ''}offset)` : ''} failed ` +
            `(attempt ${attempt + 1}/${MAX_TRANSPORT_RETRIES}): ${detail} — retrying in ${waitMs / 1000}s`,
          );
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw new SnapTradeTransportError(
          `SnapTrade network error for ${method} ${path} after ${MAX_TRANSPORT_RETRIES} attempts: ${detail}`,
          error,
        );
      }

      const elapsed = Date.now() - requestStart;
      if (response.status === 429) {
        if (httpRetries >= maxHttpRetries) {
          throw new SnapTradeError('SnapTrade API error: max retries exceeded', 429);
        }
        httpRetries++;
        const headerLookup = Object.fromEntries(
          Object.entries(response.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        const retryAfter = Number(headerLookup['retry-after'] ?? 0);
        const waitMs = retryAfter > 0 ? retryAfter * 1000 : Math.pow(2, httpRetries) * 1000;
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

      if (!response.body) return null as T;
      try {
        return JSON.parse(response.body) as T;
      } catch (error) {
        // Unreadable success body — retry like a transport failure rather than aborting.
        lastTransportError = new SnapTradeTransportError(
          `invalid JSON in 200 response (${elapsed}ms, ${response.body.length} chars): ${response.body.slice(0, 120)}`,
          error,
        );
        if (attempt < MAX_TRANSPORT_RETRIES - 1) {
          this.options.logger?.warn(
            `SnapTrade: ${method} ${path} returned an unreadable body (attempt ${attempt + 1}/${MAX_TRANSPORT_RETRIES}): ` +
            `${(lastTransportError as Error).message} — retrying`,
          );
          continue;
        }
        throw lastTransportError;
      }
    }
    throw new SnapTradeTransportError(
      `SnapTrade network error for ${method} ${path}: ${this.describeFailure(lastTransportError)}`,
      lastTransportError,
    );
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
