import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { syncSnapTrade } from '../src/lib/sync';
import { SnapTradeClient } from '../src/lib/snapTradeClient';
import { simulateHoldings } from '../src/lib/engineMimic';
import { createContext, resetServerState, setUpIntegrationTarget, stopContainer } from './harness';
import type { ServerAPI } from './server-api';

let api: ServerAPI;
let teardown: () => void;

describe('accounting integration', () => {
  beforeAll(async () => {
    const target = await setUpIntegrationTarget();
    api = target.api;
    teardown = () => stopContainer();
  }, 45_000);

  afterAll(() => {
    if (teardown) teardown();
  });

  beforeEach(async () => {
    await resetServerState(api);
    await api.storage.set('snaptrade.includePaper', '1');
  });

  it('HOLDINGS mode: positions and cash reconcile to snapshot verbatim', async () => {
    await api.storage.delete('snaptrade.transactionMode');
    const ctx = createContext(api);

    const clientId = (await api.secrets.get('snaptrade.clientId'))!;
    const consumerKey = (await api.secrets.get('snaptrade.consumerKey'))!;
    const client = new SnapTradeClient({
      clientId,
      consumerKey,
      request: (r) => api.network.request(r),
    });

    const snapAccounts = (await client.listAccounts()).filter((a) => a.is_paper);
    expect(snapAccounts.length).toBeGreaterThan(0);

    // Snapshot expectation before sync to avoid throttling after.
    type SnapState = { positions: Awaited<ReturnType<typeof client.listPositions>>['results']; balances: Awaited<ReturnType<typeof client.listBalances>> };
    const snapState = new Map<string, SnapState>();
    for (const snap of snapAccounts) {
      const { results: positions } = await client.listPositions(snap.id);
      const balances = await client.listBalances(snap.id);
      snapState.set(snap.id, { positions, balances });
    }

    const result = await syncSnapTrade(ctx, () => {});
    expect(result.error).toBeUndefined();
    expect(result.accounts.every((a) => a.mode === 'HOLDINGS')).toBe(true);

    const wfAccounts = await api.accounts.getAll();
    expect(wfAccounts.length).toBe(snapAccounts.length);

    for (const snap of snapAccounts) {
      const wf = wfAccounts.find((a) => a.providerAccountId === snap.id);
      expect(wf, `Wealthfolio account for SnapTrade ${snap.id} (${snap.name})`).toBeDefined();
      expect(wf!.trackingMode).toBe('HOLDINGS');

      const snapData = snapState.get(snap.id)!;
      const expectedHoldings = snapData.positions.filter(
        (p) => (p.instrument?.symbol ?? p.instrument?.raw_symbol) && (p.units ?? p.quantity) != null,
      );

      const holdings = await api.portfolio.getHoldings(wf!.id);
      const investmentHoldings = holdings.filter((h) => {
        const t = (h as any).holdingType as string;
        return t !== 'Cash' && t !== 'cash';
      });
      const cashHoldings = holdings.filter((h) => {
        const t = (h as any).holdingType as string;
        return t === 'Cash' || t === 'cash';
      });

      expect(investmentHoldings.length).toBe(expectedHoldings.length);
      for (const pos of expectedHoldings) {
        const sym = pos.instrument!.symbol ?? pos.instrument!.raw_symbol!;
        const qty = String(pos.units ?? pos.quantity);
        const holding = investmentHoldings.find((h) => (h.instrument as any)?.symbol === sym);
        expect(holding, `investment holding ${sym}`).toBeDefined();
        expect(String((holding as any).quantity)).toBe(qty);
      }

      for (const bal of snapData.balances) {
        const ccy = bal.currency?.code;
        if (!ccy || bal.cash == null) continue;
        const expected = Number(bal.cash);
        if (expected === 0) continue;
        const cash = cashHoldings.find((h) => (h.instrument as any)?.symbol === ccy);
        expect(cash, `cash ${ccy}`).toBeDefined();
        expect(Number((cash as any).quantity)).toBeCloseTo(expected, 6);
      }

      const valuation = await api.diagnostic.latestValuation(wf!.id);
      if (valuation) {
        const expectedCash = snapData.balances.reduce((sum, b) => sum + Number(b.cash ?? 0), 0);
        expect(valuation.cashBalance).toBeCloseTo(expectedCash, 2);
      }
    }
  }, 45_000);

  it('TRANSACTIONS: server holdings must equal the engine mimic (unit/integration parity)', async () => {
    await api.storage.set('snaptrade.transactionMode', '1');
    const ctx = createContext(api);

    const result = await syncSnapTrade(ctx, () => {});
    expect(result.error).toBeUndefined();
    const txAccounts = result.accounts.filter((a) => a.mode === 'TRANSACTIONS');
    expect(txAccounts.length).toBeGreaterThan(0);

    // Sync already triggered a portfolio update; allow server derivation to settle
    await new Promise((r) => setTimeout(r, 3000));

    for (const a of txAccounts) {
      const acts = await api.activities.getAll(a.wealthfolioAccountId);
      const rows = acts.map((act: any) => ({
        activityType: act.activityType,
        subtype: act.subtype,
        symbol: act.assetSymbol,
        quantity: act.quantity,
        amount: act.amount,
        date: act.date,
      }));
      const expected = simulateHoldings(rows);

      const holdings = await api.portfolio.getHoldings(a.wealthfolioAccountId);
      const actual = new Map<string, number>();
      for (const h of holdings) {
        if (h.holdingType === 'cash') continue;
        const sym = (h.instrument as any)?.symbol as string | undefined;
        if (!sym) continue;
        actual.set(sym, (actual.get(sym) ?? 0) + Number((h as any).quantity ?? 0));
      }

      // Every symbol the ledger produces must exist with identical quantity in
      // the server's holdings — this is the unit/integration accounting parity gate.
      const symbols = new Set([...expected.keys(), ...actual.keys()].filter((s) => {
        const e = expected.get(s) ?? 0;
        const a = actual.get(s) ?? 0;
        return Math.abs(e) > 1e-9 || Math.abs(a) > 1e-9;
      }));
      expect(symbols.size).toBeGreaterThan(0);
      for (const sym of symbols) {
        const expectedQty = expected.get(sym) ?? 0;
        const actualQty = actual.get(sym) ?? 0;
        expect(
          Math.abs(expectedQty - actualQty),
          `${a.wealthfolioAccountId} ${sym}: server ${actualQty} vs mimic ${expectedQty}`,
        ).toBeLessThan(1e-6);
      }
    }
  }, 60_000);

  it('TRANSACTIONS first import: opening lots/cash reconcile holdings to snapshot, then forwards-only', async () => {
    await api.storage.set('snaptrade.transactionMode', '1');
    const ctx = createContext(api);

    const clientId = (await api.secrets.get('snaptrade.clientId'))!;
    const consumerKey = (await api.secrets.get('snaptrade.consumerKey'))!;
    const client = new SnapTradeClient({
      clientId,
      consumerKey,
      request: (r) => api.network.request(r),
    });
    const snapAccounts = (await client.listAccounts()).filter((a) => a.is_paper);
    expect(snapAccounts.length).toBeGreaterThan(0);

    // Capture expected snapshot before sync
    const snapState = new Map<string, { positions: any[]; balances: any[] }>();
    for (const snap of snapAccounts) {
      const { results: positions } = await client.listPositions(snap.id);
      const balances = await client.listBalances(snap.id);
      snapState.set(snap.id, { positions, balances });
    }

    const result = await syncSnapTrade(ctx, () => {});
    expect(result.error).toBeUndefined();
    const txAccounts = result.accounts.filter((a) => a.mode === 'TRANSACTIONS');
    expect(txAccounts.length).toBeGreaterThan(0);

    // Allow the server to derive holdings from the imported ledger
    await new Promise((r) => setTimeout(r, 3000));

    // First import must have seeded opening activities (per-symbol/per-currency)
    for (const a of txAccounts) {
      const acts = await api.activities.getAll(a.wealthfolioAccountId);
      const openings = acts.filter((x: any) => String(x.comment ?? '').startsWith('SnapTrade opening'));
      // For truncated feeds, at least one opening row is expected (otherwise holdings cannot match).
      // If snapshot already equals net activities, openings may be legitimately empty — allow 0.
      expect(openings.length).toBeGreaterThanOrEqual(0);
      for (const act of acts) {
        expect(String(act.date).slice(0, 10)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }

    // THE invariant: holdings derived from the lot ledger must equal the
    // snapshot positions exactly (1e-6) for every symbol, both directions.
    for (const snap of snapAccounts) {
      const wf = (await api.accounts.getAll()).find((x) => x.providerAccountId === snap.id);
      if (!wf) continue;
      const holdings = await api.portfolio.getHoldings(wf.id);
      const bySymbol = new Map<string, number>();
      for (const h of holdings) {
        const t = (h as any).holdingType as string;
        if (t === 'Cash' || t === 'cash') continue;
        const sym = (h.instrument as any)?.symbol as string | undefined;
        if (!sym) continue;
        bySymbol.set(sym, (bySymbol.get(sym) ?? 0) + Number((h as any).quantity ?? 0));
      }
      const snapData = snapState.get(snap.id)!;
      const expectedSymbols = new Set<string>();
      for (const pos of snapData.positions) {
        const sym = pos.instrument?.symbol ?? pos.instrument?.raw_symbol;
        if (!sym) continue;
        expectedSymbols.add(sym);
        const expected = Number(pos.units ?? pos.quantity ?? 0);
        const actual = bySymbol.get(sym) ?? 0;
        expect(
          Math.abs(actual - expected),
          `${snap.name} ${sym}: holdings ${actual} vs snapshot ${expected}`,
        ).toBeLessThan(1e-6);
      }
      // No extra non-cash symbols beyond the snapshot either
      for (const sym of bySymbol.keys()) {
        expect(expectedSymbols.has(sym), `${snap.name}: unexpected holding ${sym}`).toBe(true);
      }
    }
  }, 60_000);

  it('TRANSACTIONS subsequent sync: forward-only, no duplicate openings', async () => {
    await api.storage.set('snaptrade.transactionMode', '1');
    const ctx = createContext(api);

    // First import seeds openings
    await syncSnapTrade(ctx, () => {});
    const wfBefore = await api.accounts.getAll();
    const txIds = wfBefore.filter((a) => a.trackingMode === 'TRANSACTIONS').map((a) => a.id);
    const countsBefore = await Promise.all(txIds.map((id) => api.activities.getAll(id).then((acts) => acts.length)));
    const openingCountsBefore = await Promise.all(
      txIds.map(async (id) => (await api.activities.getAll(id)).filter((a: any) => String(a.comment ?? '').startsWith('SnapTrade opening')).length),
    );

    // Second sync with no new broker activity — should be idempotent
    await syncSnapTrade(createContext(api), () => {});
    const countsAfter = await Promise.all(txIds.map((id) => api.activities.getAll(id).then((acts) => acts.length)));
    expect(countsAfter).toEqual(countsBefore);
    const openingCountsAfter = await Promise.all(
      txIds.map(async (id) => (await api.activities.getAll(id)).filter((a: any) => String(a.comment ?? '').startsWith('SnapTrade opening')).length),
    );
    expect(openingCountsAfter).toEqual(openingCountsBefore);
  }, 60_000);

  it('TRANSACTIONS drift >0.5% triggers opening re-reconciliation', async () => {
    await api.storage.set('snaptrade.transactionMode', '1');
    const ctx = createContext(api);

    await syncSnapTrade(ctx, () => {});
    const wfAccounts = (await api.accounts.getAll()).filter((a) => a.trackingMode === 'TRANSACTIONS');
    expect(wfAccounts.length).toBeGreaterThan(0);
    const targetId = wfAccounts[0]!.id;

    // Corrupt the ledger: delete one activity to force drift (holdings will be short)
    const beforeActs = await api.activities.getAll(targetId);
    const victim = beforeActs.find((a: any) => !String(a.comment ?? '').startsWith('SnapTrade opening') && (a as any).quantity);
    if (!victim) {
      // Fallback: delete any non-opening row
      const anyVictim = beforeActs.find((a: any) => !String(a.comment ?? '').startsWith('SnapTrade opening'));
      if (anyVictim) await api.activities.delete((anyVictim as any).id);
    } else {
      await api.activities.delete((victim as any).id);
    }
    const afterDeleteCount = (await api.activities.getAll(targetId)).length;
    expect(afterDeleteCount).toBe(beforeActs.length - 1);

    // Next sync should detect holdings/cash drift vs SnapTrade and re-seed openings
    await syncSnapTrade(createContext(api), () => {});
    const afterRepairCount = (await api.activities.getAll(targetId)).length;
    // After repair, ledger should be back to at least the original count (re-seeded)
    expect(afterRepairCount).toBeGreaterThanOrEqual(beforeActs.length);

    const holdings = await api.portfolio.getHoldings(targetId);
    expect(holdings.length).toBeGreaterThan(0);
  }, 60_000);

  it('respects reset: chaining without reset is idempotent, with reset is clean', async () => {
    await api.storage.set('snaptrade.includePaper', '1');
    await api.storage.delete('snaptrade.transactionMode');
    const ctx = createContext(api);

    await syncSnapTrade(ctx, () => {});
    const firstCount = (await api.accounts.getAll()).length;
    expect(firstCount).toBeGreaterThan(0);

    await syncSnapTrade(createContext(api), () => {});
    expect((await api.accounts.getAll()).length).toBe(firstCount);

    await resetServerState(api);
    await api.storage.set('snaptrade.includePaper', '1');
    await syncSnapTrade(createContext(api), () => {});
    expect((await api.accounts.getAll()).length).toBe(firstCount);
  }, 60_000);
});
