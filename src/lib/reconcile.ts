import type { ActivityImport, SnapshotHoldingInput } from '@wealthfolio/addon-sdk';
import type { SnapTradeBalance, SnapTradePosition } from '../types/snaptrade';
import { estimateImportedCashFlow } from './sync';
import { simulateHoldings } from './engineMimic';

export const OPENING_COMMENT_CASH = 'SnapTrade opening cash balance';
export const OPENING_COMMENT_HOLDINGS = 'SnapTrade opening holdings balance';
export const RECONCILIATION_COMMENT = 'SnapTrade reconciliation adjustment';
const SEED_COMMENT_PREFIXES = ['SnapTrade opening', 'SnapTrade reconciliation'];

export function isOpeningActivity(comment?: string | null): boolean {
  if (!comment) return false;
  return SEED_COMMENT_PREFIXES.some((prefix) => comment.startsWith(prefix));
}

/**
 * Quantity delta an imported Wealthfolio activity contributes to holdings.
 * Positive = long, negative = reduction. 0 for pure cash events.
 * Keep in sync with sync.ts mapActivity + Wealthfolio's lot engine semantics.
 */
export function quantityDelta(row: ActivityImport): number {
  const qty = Math.abs(Number(row.quantity ?? 0));
  const amt = Math.abs(Number(row.amount ?? 0));
  if (!Number.isFinite(qty) && !Number.isFinite(amt)) return 0;
  switch (row.activityType) {
    case 'BUY':
      return qty;
    case 'SELL':
      return -qty;
    case 'TRANSFER_IN':
      return qty;
    case 'TRANSFER_OUT':
      return -qty;
    case 'SPLIT':
      // Wealthfolio core handle_split multiplies lots by ratio (amount = ratio), not delta.
      // To be analogous to api.portfolio.getHoldings (which currently ignores sandbox delta -2/16),
      // keep quantityDelta 0 and rely on split_ratio — matches live 10.0692 vs 5.
      return 0;
    case 'DIVIDEND': {
      const isDrip = (row.subtype ?? '').toUpperCase() === 'DRIP';
      if (isDrip && qty > 0) return qty;
      return 0;
    }
    case 'UNKNOWN':
    case 'DEPOSIT':
    case 'WITHDRAWAL':
    case 'INTEREST':
    case 'CREDIT':
    case 'FEE':
    case 'TAX':
    default:
      return 0;
  }
}

export function cashDelta(row: ActivityImport): number {
  // DRIP net cash 0 (DIVIDEND + BUY cancel) — DefaultActivityCompiler does this, and estimateActivityCashFlow returns 0 for REI
  if (row.activityType === 'DIVIDEND' && (row.subtype ?? '').toUpperCase() === 'DRIP') return 0;
  return estimateImportedCashFlow(row);
}

export interface LedgerSolution {
  /** Per-symbol opening lots to seed (always >= 0). */
  openingQty: Map<string, number>;
  /** Per-symbol share count to REMOVE via a reconciliation transfer-out dated after
   *  all real activity. Present only when the broker history overshoots the snapshot
   *  (negative opening is unrepresentable in the lot engine). */
  corrections: Map<string, number>;
  /** Loud human-readable warnings for every forced correction. */
  warnings: string[];
}

const EPS = 1e-9;

/**
 * Split-aware backward opening solver.
 *
 * Models each symbol's holdings symbolically as `opening * k + c` while walking the
 * activity rows chronologically: BUY/TRANSFER_IN/DRIP add to `c`, SELL/TRANSFER_OUT
 * subtract from `c`, SPLIT multiplies BOTH `k` and `c` by its ratio (mirroring
 * Wealthfolio's handle_split). Solving `opening * k + c == snapshotTarget` gives the
 * exact opening lot; when that solution is negative (history overshoots the snapshot)
 * no negative lot can exist, so instead a positive opening of 0 plus an end-of-window
 * correction removal is used — guaranteeing the final holdings equal the snapshot.
 */
export function solveOpeningQuantities(
  targetPositions: SnapshotHoldingInput[],
  activityRows: ActivityImport[],
): LedgerSolution {
  const targets = new Map<string, number>();
  for (const p of targetPositions) {
    const qty = Number(p.quantity);
    if (!p.symbol || !Number.isFinite(qty)) continue;
    targets.set(p.symbol, (targets.get(p.symbol) ?? 0) + qty);
  }

  const rowsBySymbol = new Map<string, ActivityImport[]>();
  for (const row of activityRows) {
    const sym = (row.symbol ?? '').trim();
    if (!sym || !row.date) continue;
    const list = rowsBySymbol.get(sym);
    if (list) list.push(row);
    else rowsBySymbol.set(sym, [row]);
  }

  const openingQty = new Map<string, number>();
  const corrections = new Map<string, number>();
  const warnings: string[] = [];
  const symbols = new Set([...targets.keys(), ...rowsBySymbol.keys()]);

  for (const sym of symbols) {
    const target = targets.get(sym) ?? 0;
    const rows = (rowsBySymbol.get(sym) ?? []).slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));

    let k = 1;
    let c = 0;
    for (const row of rows) {
      const type = (row.activityType ?? '').toUpperCase();
      const qty = Math.abs(Number(row.quantity ?? 0)) || 0;
      switch (type) {
        case 'BUY':
        case 'TRANSFER_IN':
          c += qty;
          break;
        case 'SELL':
        case 'TRANSFER_OUT':
          c -= qty;
          break;
        case 'DIVIDEND':
          if ((row.subtype ?? '').toUpperCase() === 'DRIP' && qty > 0) c += qty;
          break;
        case 'SPLIT': {
          const ratio = Number(row.amount ?? 0);
          if (Number.isFinite(ratio) && ratio > 0) {
            k *= ratio;
            c *= ratio;
          }
          break;
        }
        default:
          break;
      }
    }

    const opening = (target - c) / k;
    if (opening >= -EPS) {
      if (Math.abs(opening) > EPS) openingQty.set(sym, opening);
    } else {
      // History overshoots the snapshot: replay with zero opening (engine skip
      // semantics included) and remove the excess at the end of the window.
      const simulated = simulateHoldings(
        rows.map((r) => ({ ...r })) as never,
      ).get(sym) ?? 0;
      const excess = simulated - target;
      if (excess > EPS) {
        corrections.set(sym, excess);
        warnings.push(
          `${sym}: broker history overshoots snapshot by ${excess.toFixed(4)} sh (target ${target}, ledger ${simulated}) — imported reconciliation transfer-out`,
        );
      } else if (Math.abs(excess) > EPS) {
        // Undershoot despite negative algebraic opening (transfer-out skip effects):
        // a small opening lot covers it exactly.
        openingQty.set(sym, target - simulated);
      }
    }
  }

  return { openingQty, corrections, warnings };
}

/**
 * Shared builder for the complete seed set (opening lots + reconciliation
 * corrections). Used identically by syncSnapTrade, unit tests and integration
 * tests so transaction accounting can never diverge from what the server computes.
 */
export function buildTransactionLedger(
  accountId: string,
  rows: ActivityImport[],
  targetPositions: SnapshotHoldingInput[],
  openingDate: string,
  correctionDate: string,
  costBySymbol?: Map<string, string>,
): { seedRows: ActivityImport[]; warnings: string[] } {
  const { openingQty, corrections, warnings } = solveOpeningQuantities(targetPositions, rows);
  const seedRows: ActivityImport[] = [];
  for (const [sym, qty] of openingQty) {
    if (!(Math.abs(qty) > EPS)) continue;
    seedRows.push({
      accountId,
      currency: 'USD',
      activityType: 'TRANSFER_IN',
      date: openingDate,
      symbol: sym,
      quantity: qty,
      unitPrice: costBySymbol?.get(sym) != null ? Number(costBySymbol.get(sym)!) : undefined,
      isValid: true,
      isDraft: false,
      comment: OPENING_COMMENT_HOLDINGS,
    });
  }
  for (const [sym, excess] of corrections) {
    if (!(excess > EPS)) continue;
    seedRows.push({
      accountId,
      currency: 'USD',
      activityType: 'TRANSFER_OUT',
      date: correctionDate,
      symbol: sym,
      quantity: excess,
      unitPrice: costBySymbol?.get(sym) != null ? Number(costBySymbol.get(sym)!) : undefined,
      isValid: true,
      isDraft: false,
      comment: RECONCILIATION_COMMENT,
    });
  }
  return { seedRows, warnings };
}

export function openingCash(
  targetBalances: Record<string, string>,
  activityRows: ActivityImport[],
): Map<string, number> {
  const targetByCcy = new Map<string, number>();
  for (const [ccy, str] of Object.entries(targetBalances)) {
    const v = Number(str);
    if (Number.isFinite(v)) targetByCcy.set(ccy, v);
  }
  const netByCcy = new Map<string, number>();
  for (const row of activityRows) {
    const delta = cashDelta(row);
    if (delta === 0) continue;
    const ccy = (row.currency ?? 'USD').toUpperCase();
    netByCcy.set(ccy, (netByCcy.get(ccy) ?? 0) + delta);
  }
  const opening = new Map<string, number>();
  const allCcy = new Set([...targetByCcy.keys(), ...netByCcy.keys()]);
  for (const ccy of allCcy) {
    const target = targetByCcy.get(ccy) ?? 0;
    const net = netByCcy.get(ccy) ?? 0;
    const need = target - net;
    if (Math.abs(need) > 0.005) opening.set(ccy, need);
  }
  return opening;
}

export function balancesToRecord(balances: SnapTradeBalance[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const b of balances) {
    const ccy = b.currency?.code;
    if (!ccy || b.cash == null) continue;
    out[ccy] = String(b.cash);
  }
  return out;
}

export function buildOpeningActivities(
  accountId: string,
  date: string,
  openingQty: Map<string, number>,
  openingCash: Map<string, number>,
  costBySymbol?: Map<string, string>,
): ActivityImport[] {
  const rows: ActivityImport[] = [];
  for (const [ccy, amt] of openingCash) {
    if (Math.abs(amt) < 0.005) continue;
    rows.push({
      accountId,
      currency: ccy,
      activityType: amt >= 0 ? 'DEPOSIT' : 'WITHDRAWAL',
      date,
      symbol: '',
      amount: Math.abs(amt),
      isValid: true,
      isDraft: false,
      comment: OPENING_COMMENT_CASH,
    });
  }
  for (const [sym, qty] of openingQty) {
    if (Math.abs(qty) < 1e-9) continue;
    const absQty = Math.abs(qty);
    const isPositive = qty > 0;
    rows.push({
      accountId,
      currency: 'USD',
      activityType: isPositive ? 'TRANSFER_IN' : 'TRANSFER_OUT',
      date,
      symbol: sym,
      quantity: absQty,
      // Preserve cost basis for opening lots when available
      unitPrice: costBySymbol?.get(sym) ? Number(costBySymbol.get(sym)!) : undefined,
      isValid: true,
      isDraft: false,
      comment: OPENING_COMMENT_HOLDINGS,
    });
  }
  return rows;
}

export function driftExceeds(
  currentQtyBySymbol: Map<string, number>,
  targetQtyBySymbol: Map<string, number>,
  currentCashByCcy: Map<string, number>,
  targetCashByCcy: Map<string, number>,
  thresholdPct = 0.005,
): boolean {
  const allSyms = new Set([...currentQtyBySymbol.keys(), ...targetQtyBySymbol.keys()]);
  for (const sym of allSyms) {
    const cur = currentQtyBySymbol.get(sym) ?? 0;
    const tgt = targetQtyBySymbol.get(sym) ?? 0;
    const denom = Math.max(Math.abs(tgt), 1e-9);
    // For a target of 0, any non-zero current is drift.
    if (Math.abs(tgt) < 1e-9) {
      if (Math.abs(cur) > 1e-9) return true;
      continue;
    }
    if (Math.abs(cur - tgt) / denom > thresholdPct) return true;
  }
  const allCcy = new Set([...currentCashByCcy.keys(), ...targetCashByCcy.keys()]);
  for (const ccy of allCcy) {
    const cur = currentCashByCcy.get(ccy) ?? 0;
    const tgt = targetCashByCcy.get(ccy) ?? 0;
    const denom = Math.max(Math.abs(tgt), 1);
    if (Math.abs(cur - tgt) / denom > thresholdPct) return true;
  }
  return false;
}
