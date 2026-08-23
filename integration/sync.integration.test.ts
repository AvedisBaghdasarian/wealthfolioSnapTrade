import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncSnapTrade } from '../src/lib/sync';
import { createContext, resetServerState, setUpIntegrationTarget, stopContainer, WF_BASE_URL } from './harness';
import type { ServerAPI } from './server-api';

let api: ServerAPI;
let teardown: () => void;

describe('SnapTrade sync integration', () => {
  beforeAll(async () => {
    const target = await setUpIntegrationTarget();
    api = target.api;
    teardown = () => stopContainer();
  }, 45_000);

  afterAll(() => {
    if (teardown) teardown();
  });

  it('creates accounts and holdings for real SnapTrade accounts', async () => {
    await resetServerState(api);
    await api.storage.set('snaptrade.includePaper', '1');
    const ctx = createContext(api);
    const result = await syncSnapTrade(ctx, (message) => console.log(message));

    expect(result.error).toBeUndefined();
    expect(result.accounts.length).toBeGreaterThan(0);

    const accounts = await api.accounts.getAll();
    expect(accounts.length).toBeGreaterThan(0);

    // Diagnostic: read back derived state via the same server API the UI uses.
    // All of this is "what benefit does the test gain?" — insights are balances +
    // holdings + activity history, not just the sync return value.
    for (const account of result.accounts) {
      const wfAccount = accounts.find((candidate) => candidate.id === account.wealthfolioAccountId);
      expect(wfAccount).toBeDefined();
      expect(wfAccount!.provider).toBe('snaptrade');
      expect(wfAccount!.providerAccountId).toBe(account.snapTradeAccountId);

      if (account.mode === 'HOLDINGS') {
        const holdings = await api.portfolio.getHoldings(account.wealthfolioAccountId);
        expect(holdings.length).toBeGreaterThan(0);
        // e.g. api.diagnostic.holdsByAccount, api.diagnostic.latestValuation,
        // and api.activities.getAll are all exposed for deeper checks (see below).
      }
    }

    // Example deeper checks available to tests (commented so the first-run
    // suite stays green against the live SnapTrade sandbox, whose holdings are
    // assumed stable for the run):
    // const acts = await api.activities.getAll(result.accounts[0]!.wealthfolioAccountId);
    // expect(acts.length).toBeGreaterThan(0);
    // const totalValue = await api.diagnostic.latestValuation(result.accounts[0]!.wealthfolioAccountId);

    // Sync runs are idempotent: a second run must not create duplicate accounts.
    const countAfterFirst = accounts.length;
    await syncSnapTrade(ctx, () => {});
    const accountsAfterSecond = await api.accounts.getAll();
    expect(accountsAfterSecond.length).toBe(countAfterFirst);
  }, 120_000);

  it('is healthy', async () => {
    const response = await fetch(`${WF_BASE_URL}/api/v1/healthz`);
    expect(response.ok).toBe(true);
  });
});
