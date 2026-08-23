import { describe, it, expect } from 'vitest';
import { mapActivity } from './sync';
import { buildTransactionLedger } from './reconcile';
import { simulateHoldings } from './engineMimic';
import type { ActivityImport, SnapshotHoldingInput } from '@wealthfolio/addon-sdk';
import ind from '../../integration/fixtures/9caece73-72d4-4bce-b2aa-e6f824ce3ec7.json';
import ira from '../../integration/fixtures/0a25a347-108a-47d6-9764-1371c5069b58.json';

// THE invariant: after importing the full ledger (real activities + solved
// openings + forced corrections), the engine's holdings MUST equal the
// SnapTrade snapshot exactly. This is the same builder syncSnapTrade uses,
// so unit tests cannot diverge from what the addon imports.
const EXPECTED_INDIVIDUAL: Record<string, number> = {
  AAPL: 5,
  MSFT: 10,
  TSLA: 8,
  SPY: 15,
  BTC: 0.25,
};
const EXPECTED_IRA: Record<string, number> = {
  NVDA: 12,
  GOOGL: 3,
  FXAIX: 120.5432,
  SPAXX: 3500,
};

function ledgerHoldings(activities: any[], positions: any[]): {
  holdings: Map<string, number>;
  warnings: string[];
} {
  const rows = activities.map((a: any) => mapActivity('ledger', a)).filter((r) => r.date);
  const target = positions.map((p) => ({
    symbol: p.instrument.symbol,
    quantity: String(p.units ?? p.quantity),
  })) as SnapshotHoldingInput[];
  const dates = rows.map((r) => String(r.date)).sort();
  const { seedRows, warnings } = buildTransactionLedger(
    'ledger',
    rows,
    target,
    dates[0]!,
    '2026-12-31', // correction date after all history
  );
  return { holdings: simulateHoldings([...seedRows, ...rows] as ActivityImport[]), warnings };
}

describe('accounting: end state must equal the snapshot, always', () => {
  it('Individual fixture reconciles to snapshot exactly', () => {
    const raw: any = ind;
    const { holdings, warnings } = ledgerHoldings(raw.activities, raw.positions);
    for (const [sym, expected] of Object.entries(EXPECTED_INDIVIDUAL)) {
      expect(holdings.get(sym) ?? 0, `${sym}`).toBeCloseTo(expected, 6);
    }
    // AAPL history overshoots snapshot -> forced correction must be loudly flagged
    expect(warnings.some((w) => w.startsWith('AAPL:'))).toBe(true);
  });

  it('IRA fixture reconciles to snapshot exactly', () => {
    const raw: any = ira;
    const { holdings } = ledgerHoldings(raw.activities, raw.positions);
    for (const [sym, expected] of Object.entries(EXPECTED_IRA)) {
      expect(holdings.get(sym) ?? 0, `${sym}`).toBeCloseTo(expected, 6);
    }
  });

  it('no symbol ends above or below snapshot', () => {
    for (const [raw, expected] of [
      [ind, EXPECTED_INDIVIDUAL],
      [ira, EXPECTED_IRA],
    ] as const) {
      const fx: any = raw;
      const { holdings } = ledgerHoldings(fx.activities, fx.positions);
      // Every symbol that appears anywhere must match its snapshot value
      const allSyms = new Set<string>([
        ...holdings.keys(),
        ...Object.keys(expected),
      ]);
      for (const sym of allSyms) {
        expect(holdings.get(sym) ?? 0, `${sym} in ${fx.account.name}`).toBeCloseTo(expected[sym] ?? 0, 6);
      }
    }
  });
});
