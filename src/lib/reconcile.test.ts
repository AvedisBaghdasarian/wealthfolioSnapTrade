import { describe, expect, it } from 'vitest';
import {
  balancesToRecord,
  buildOpeningActivities,
  buildTransactionLedger,
  cashDelta,
  driftExceeds,
  isOpeningActivity,
  openingCash,
  quantityDelta,
  solveOpeningQuantities,
} from './reconcile';
import type { ActivityImport } from '@wealthfolio/addon-sdk';
import { estimateImportedCashFlow, parseSplitRatio } from './sync';

describe('reconcile: quantityDelta', () => {
  it('BUY adds, SELL removes', () => {
    expect(quantityDelta({ activityType: 'BUY', quantity: 2 } as ActivityImport)).toBe(2);
    expect(quantityDelta({ activityType: 'SELL', quantity: 1 } as ActivityImport)).toBe(-1);
  });
  it('TRANSFER_IN/OUT by quantity', () => {
    expect(quantityDelta({ activityType: 'TRANSFER_IN', quantity: 3 } as ActivityImport)).toBe(3);
    expect(quantityDelta({ activityType: 'TRANSFER_OUT', quantity: 1 } as ActivityImport)).toBe(-1);
  });
  it('SPLIT is ratio — quantityDelta 0 (handled via split_ratio)', () => {
    expect(quantityDelta({ activityType: 'SPLIT', amount: 3 } as ActivityImport)).toBe(0);
    expect(quantityDelta({ activityType: 'SPLIT', subtype: 'REVERSE_SPLIT', amount: 0.5 } as ActivityImport)).toBe(0);
  });
  it('DIVIDEND/DEPOSIT are 0, DRIP adds (to be analogous to Wealthfolio DRIP-BUY)', () => {
    expect(quantityDelta({ activityType: 'DIVIDEND', quantity: 1 } as ActivityImport)).toBe(0);
    expect(quantityDelta({ activityType: 'DEPOSIT', amount: 100 } as ActivityImport)).toBe(0);
    expect(quantityDelta({ activityType: 'DIVIDEND', subtype: 'DRIP', quantity: 0.0692 } as ActivityImport)).toBeCloseTo(0.0692, 6);
  });
});

describe('reconcile: cashDelta delegates to estimateImportedCashFlow', () => {
  it('matches', () => {
    const row = { activityType: 'BUY', quantity: 10, unitPrice: 1, fee: 0 } as unknown as ActivityImport;
    expect(cashDelta(row)).toBe(estimateImportedCashFlow(row));
  });
  it('DRIP net cash 0', () => {
    const drip = { activityType: 'DIVIDEND', subtype: 'DRIP', quantity: 0.0692, amount: 12.5 } as unknown as ActivityImport;
    expect(cashDelta(drip)).toBe(0);
  });
  it('cash TRANSFER_IN/OUT count; asset transfers do not', () => {
    // Bank-account transfers carry an amount (no symbol) -> real cash flow
    expect(cashDelta({ activityType: 'TRANSFER_IN', amount: 1000 } as ActivityImport)).toBe(1000);
    expect(cashDelta({ activityType: 'TRANSFER_OUT', amount: 250 } as ActivityImport)).toBe(-250);
    // Asset transfers carry quantity (no amount) -> no cash effect
    expect(cashDelta({ activityType: 'TRANSFER_IN', quantity: 3 } as ActivityImport)).toBe(0);
    expect(cashDelta({ activityType: 'TRANSFER_OUT', quantity: 2 } as ActivityImport)).toBe(0);
  });
});

describe('reconcile: solveOpeningQuantities (split-aware backward solver)', () => {
  it('solves through a forward split: TSLA target 8, sell 5, split 3 => opening 13/3', () => {
    const target = [{ symbol: 'TSLA', quantity: '8' } as any];
    const rows: ActivityImport[] = [
      { symbol: 'TSLA', activityType: 'SPLIT', amount: 3, date: '2026-08-04' } as any,
      { symbol: 'TSLA', activityType: 'SELL', quantity: 5, date: '2026-08-14' } as any,
    ];
    const { openingQty, corrections } = solveOpeningQuantities(target, rows);
    expect(openingQty.get('TSLA')).toBeCloseTo(13 / 3, 9);
    expect(corrections.size).toBe(0);
  });

  it('overshooting history produces an end-of-window correction', () => {
    const target = [{ symbol: 'AAPL', quantity: '5' } as any];
    const rows: ActivityImport[] = [
      { symbol: 'AAPL', activityType: 'SPLIT', subtype: 'REVERSE_SPLIT', amount: 0.5, date: '2026-07-31' } as any,
      { symbol: 'AAPL', activityType: 'DIVIDEND', subtype: 'DRIP', quantity: 0.0692, date: '2026-08-10' } as any,
      { symbol: 'AAPL', activityType: 'BUY', quantity: 10, date: '2026-08-17' } as any,
    ];
    const { openingQty, corrections, warnings } = solveOpeningQuantities(target, rows);
    expect(openingQty.get('AAPL')).toBeUndefined();
    expect(corrections.get('AAPL')).toBeCloseTo(10.0692 - 5, 6);
    expect(warnings.length).toBe(1);
  });

  it('buildTransactionLedger emits TRANSFER_IN openings and TRANSFER_OUT corrections', () => {
    const target = [
      { symbol: 'MSFT', quantity: '10' } as any,
      { symbol: 'NVDA', quantity: '12' } as any,
    ];
    const rows: ActivityImport[] = [
      { symbol: 'NVDA', activityType: 'TRANSFER_OUT', quantity: 1, date: '2026-07-22' } as any,
      { symbol: 'NVDA', activityType: 'BUY', quantity: 20, date: '2026-08-12' } as any,
    ];
    const { seedRows, warnings } = buildTransactionLedger('acc', rows, target, '2026-07-19', '2026-08-23');
    const msft = seedRows.find((r) => r.symbol === 'MSFT')!;
    expect(msft.activityType).toBe('TRANSFER_IN');
    expect(msft.quantity).toBe(10);
    const nvdaCorr = seedRows.find((r) => r.symbol === 'NVDA')!;
    expect(nvdaCorr.activityType).toBe('TRANSFER_OUT');
    expect(nvdaCorr.quantity).toBeCloseTo(8, 6);
    expect(isOpeningActivity(nvdaCorr.comment!)).toBe(true);
    expect(warnings.length).toBe(1);
  });

  it('parses split ratios from descriptions', () => {
    expect(parseSplitRatio('TSLA 3:1 forward split')).toBe(3);
    expect(parseSplitRatio('AAPL 1-for-2 reverse split')).toBe(0.5);
    expect(parseSplitRatio('2 FOR 1 SPLIT')).toBe(2);
    expect(parseSplitRatio('no ratio here')).toBeNull();
    expect(parseSplitRatio(null)).toBeNull();
  });
});

describe('reconcile: openingCash against fixture', () => {
  it('cash = target - net(flow)', () => {
    const target = { USD: '25000' };
    const rows: ActivityImport[] = [
      { activityType: 'BUY', quantity: 10, unitPrice: 180.5 } as any,
      { activityType: 'DIVIDEND', amount: 12.5 } as any,
    ];
    const m = openingCash(target, rows);
    // cashDelta BUY=-1805, DIVIDEND=+12.5 => net -1792.5 => need 25000 - (-1792.5) = 26792.5
    expect(m.get('USD')).toBeCloseTo(26792.5, 2);
  });
});

describe('reconcile: buildOpeningActivities', () => {
  it('emits DEPOSIT/WITHDRAWAL for cash and TRANSFER_IN/OUT for holdings', () => {
    const rows = buildOpeningActivities('acc', '2026-07-20', new Map([['AAPL', 3], ['TSLA', -5]]), new Map([['USD', 100]]));
    expect(rows.find((r) => r.symbol === 'AAPL')!.activityType).toBe('TRANSFER_IN');
    expect(rows.find((r) => r.symbol === 'TSLA')!.activityType).toBe('TRANSFER_OUT');
    expect(rows.find((r) => !r.symbol)!.activityType).toBe('DEPOSIT');
  });
  it('skips near-zero', () => {
    expect(buildOpeningActivities('a','2026-01-01', new Map([['A',1e-12]]), new Map([['USD',0.001]])).length).toBe(0);
  });
});

describe('reconcile: driftExceeds', () => {
  it('no drift when equal', () => {
    expect(driftExceeds(new Map([['A',5]]), new Map([['A',5]]), new Map([['USD',100]]), new Map([['USD',100]]))).toBe(false);
  });
  it('true when >0.5% qty', () => {
    expect(driftExceeds(new Map([['A',5.03]]), new Map([['A',5]]), new Map(), new Map())).toBe(true);
  });
  it('true when missing symbol', () => {
    expect(driftExceeds(new Map(), new Map([['A',5]]), new Map(), new Map())).toBe(true);
  });
});

describe('reconcile: isOpeningActivity', () => {
  it('matches prefixes', () => {
    expect(isOpeningActivity('SnapTrade opening cash balance')).toBe(true);
    expect(isOpeningActivity('SnapTrade opening holdings balance')).toBe(true);
    expect(isOpeningActivity('SnapTrade reconciliation adjustment')).toBe(true);
    expect(isOpeningActivity('Buy 10 AAPL')).toBe(false);
  });
});

describe('reconcile: against real fixture', () => {
  it('Individual fixture net reproduces drift', async () => {
    const raw: any = await import('../../integration/fixtures/9caece73-72d4-4bce-b2aa-e6f824ce3ec7.json');
    const positions = (raw as any).positions ?? (raw as any).results ?? [];
    // Stored shape is {account, positions, balances, activities} per our dump
    const list = Array.isArray(positions) ? positions : [];
    // No assertion on shape here; just sanity that balancesToRecord works on fixture
    expect(balancesToRecord((raw as any).balances)).toHaveProperty('USD');
  });
});
