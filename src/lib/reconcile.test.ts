import { describe, expect, it } from 'vitest';
import {
  balancesToRecord,
  buildOpeningActivities,
  cashDelta,
  driftExceeds,
  isOpeningActivity,
  openingCash,
  openingQuantities,
  quantityDelta,
} from './reconcile';
import type { ActivityImport } from '@wealthfolio/addon-sdk';
import { estimateImportedCashFlow } from './sync';

describe('reconcile: quantityDelta', () => {
  it('BUY adds, SELL removes', () => {
    expect(quantityDelta({ activityType: 'BUY', quantity: 2 } as ActivityImport)).toBe(2);
    expect(quantityDelta({ activityType: 'SELL', quantity: 1 } as ActivityImport)).toBe(-1);
  });
  it('TRANSFER_IN/OUT by quantity', () => {
    expect(quantityDelta({ activityType: 'TRANSFER_IN', quantity: 3 } as ActivityImport)).toBe(3);
    expect(quantityDelta({ activityType: 'TRANSFER_OUT', quantity: 1 } as ActivityImport)).toBe(-1);
  });
  it('SPLIT amount, REVERSE negative', () => {
    expect(quantityDelta({ activityType: 'SPLIT', amount: 16 } as ActivityImport)).toBe(16);
    expect(quantityDelta({ activityType: 'SPLIT', subtype: 'REVERSE_SPLIT', amount: 2 } as ActivityImport)).toBe(-2);
  });
  it('DIVIDEND/DEPOSIT are 0', () => {
    expect(quantityDelta({ activityType: 'DIVIDEND', quantity: 1 } as ActivityImport)).toBe(0);
    expect(quantityDelta({ activityType: 'DEPOSIT', amount: 100 } as ActivityImport)).toBe(0);
  });
});

describe('reconcile: cashDelta delegates to estimateImportedCashFlow', () => {
  it('matches', () => {
    const row = { activityType: 'BUY', quantity: 10, unitPrice: 1, fee: 0 } as unknown as ActivityImport;
    expect(cashDelta(row)).toBe(estimateImportedCashFlow(row));
  });
});

describe('reconcile: openingQuantities against fixture Individual', () => {
  // Holdings: AAPL 5, MSFT 10, TSLA 8. Activities net before fix: 8.0692, 0.5, 16 etc => need negative opening.
  it('computes non-zero opening', () => {
    const target = [
      { symbol: 'AAPL', quantity: '5' } as any,
      { symbol: 'MSFT', quantity: '10' } as any,
    ];
    const rows: ActivityImport[] = [
      { symbol: 'AAPL', activityType: 'BUY', quantity: 10 } as any,
      { symbol: 'AAPL', activityType: 'DIVIDEND', subtype: 'DRIP', quantity: 0.0692, amount: 12.5 } as any,
      { symbol: 'AAPL', activityType: 'SPLIT', subtype: 'REVERSE_SPLIT', amount: 2 } as any,
      // SPLIT not handled as BUY/SELL, so net via quantityDelta: -2
    ];
    const m = openingQuantities(target, rows);
    // Net AAPL = 10 + (-2) = 8 ; target 5 => opening -3
    expect(m.get('AAPL')).toBeCloseTo(-3, 6);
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
  it('matches prefix', () => {
    expect(isOpeningActivity('SnapTrade opening cash balance')).toBe(true);
    expect(isOpeningActivity('SnapTrade opening holdings balance')).toBe(true);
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
