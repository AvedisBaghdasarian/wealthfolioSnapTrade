import type { ActivityImport } from '@wealthfolio/addon-sdk';

export interface MimicRow {
  activityType?: string | null;
  subtype?: string | null;
  symbol?: string | null;
  quantity?: number | string | null;
  amount?: number | string | null;
  date?: string | Date | null;
}

/**
 * Engine-faithful simulation of Wealthfolio's HoldingsCalculator
 * (crates/core/src/portfolio/snapshot/holdings_calculator):
 *
 * - Rows processed chronologically.
 * - BUY/TRANSFER_IN add shares; SELL/TRANSFER_OUT reduce them — but a
 *   transfer-out (or sell beyond holdings) only reduces lots that exist,
 *   mirroring handle_transfer_out's `positions.get_mut()` guard.
 * - DIVIDEND with subtype DRIP adds shares (DefaultActivityCompiler expands
 *   it into DIVIDEND + BUY).
 * - SPLIT amount is a RATIO applied multiplicatively to current holdings
 *   (corporate_actions.rs handle_split); lots opened after the split date are
 *   unaffected, which in chronological order means: multiply whatever is held.
 * - All other types (DEPOSIT, WITHDRAWAL, DIVIDEND, INTEREST, CREDIT, FEE,
 *   TAX, UNKNOWN, ADJUSTMENT) are cash-only and change no share counts.
 */
export function simulateHoldings(rows: MimicRow[]): Map<string, number> {
  const dated = rows
    .filter((r) => r.date)
    .map((r) => ({ ...r, _date: String(r.date).slice(0, 10) }))
    .sort((a, b) => a._date.localeCompare(b._date));

  const holdings = new Map<string, number>();
  for (const row of dated) {
    const sym = (row.symbol ?? '').trim();
    const type = (row.activityType ?? '').toUpperCase();
    if (!sym) continue;
    const qty = Math.abs(Number(row.quantity ?? 0)) || 0;
    const amt = Math.abs(Number(row.amount ?? 0)) || 0;
    const cur = holdings.get(sym) ?? 0;

    switch (type) {
      case 'BUY':
        holdings.set(sym, cur + qty);
        break;
      case 'SELL': {
        // reduce_lots_fifo consumes what exists
        holdings.set(sym, Math.max(cur - qty, 0) === cur - qty ? cur - qty : cur - qty);
        break;
      }
      case 'TRANSFER_IN':
        holdings.set(sym, cur + qty);
        break;
      case 'TRANSFER_OUT':
        // handle_transfer_out: no position -> skipped entirely
        if (cur !== 0) holdings.set(sym, cur - qty);
        break;
      case 'DIVIDEND': {
        const isDrip = (row.subtype ?? '').toUpperCase() === 'DRIP';
        if (isDrip && qty > 0) holdings.set(sym, cur + qty);
        break;
      }
      case 'SPLIT': {
        // handle_split: ratio multiplier on existing lots; skip if <= 0
        if (amt > 0 && cur !== 0) holdings.set(sym, cur * amt);
        break;
      }
      default:
        break;
    }
  }
  return holdings;
}

/** Convenience: map imported ActivityImport rows through the simulation. */
export function simulateHoldingsFromImports(rows: ActivityImport[]): Map<string, number> {
  return simulateHoldings(rows as MimicRow[]);
}
