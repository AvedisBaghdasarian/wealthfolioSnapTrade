import type { ActivityImport, SnapshotHoldingInput } from '@wealthfolio/addon-sdk';
import type { SnapTradeBalance, SnapTradePosition } from '../types/snaptrade';
import { estimateImportedCashFlow } from './sync';

export const OPENING_COMMENT_CASH = 'SnapTrade opening cash balance';
export const OPENING_COMMENT_HOLDINGS = 'SnapTrade opening holdings balance';
const OPENING_COMMENT_PREFIX = 'SnapTrade opening';

export function isOpeningActivity(comment?: string | null): boolean {
  if (!comment) return false;
  return comment.startsWith(OPENING_COMMENT_PREFIX);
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
    case 'SPLIT': {
      // Wealthfolio models SPLIT as amount = shares delta; subtype distinguishes direction.
      const isReverse = (row.subtype ?? '').toUpperCase().includes('REVERSE');
      return isReverse ? -amt : amt;
    }
    case 'UNKNOWN':
    case 'DEPOSIT':
    case 'WITHDRAWAL':
    case 'DIVIDEND':
    case 'INTEREST':
    case 'CREDIT':
    case 'FEE':
    case 'TAX':
    default:
      // Cash-only or non-lot events do not change share count.
      // REI/DRIP, STOCK_DIVIDEND, SPINOFF etc map to DIVIDEND/CREDIT in mapActivity and have 0 qty delta here;
      // they affect cash/valuation, not lot quantity in this model. If symbol-specific lot drift
      // remains, the 0.5% re-reconciliation will surface it via holdings comparison.
      return 0;
  }
}

export function cashDelta(row: ActivityImport): number {
  return estimateImportedCashFlow(row);
}

export function openingQuantities(
  targetPositions: SnapshotHoldingInput[],
  activityRows: ActivityImport[],
): Map<string, number> {
  const targetBySymbol = new Map<string, number>();
  for (const p of targetPositions) {
    const sym = p.symbol;
    const qty = Number(p.quantity);
    if (!sym || !Number.isFinite(qty)) continue;
    targetBySymbol.set(sym, (targetBySymbol.get(sym) ?? 0) + qty);
  }
  const netBySymbol = new Map<string, number>();
  for (const row of activityRows) {
    const sym = (row.symbol ?? '').trim();
    if (!sym) continue;
    const delta = quantityDelta(row);
    if (delta === 0) continue;
    netBySymbol.set(sym, (netBySymbol.get(sym) ?? 0) + delta);
  }
  const opening = new Map<string, number>();
  const allSymbols = new Set([...targetBySymbol.keys(), ...netBySymbol.keys()]);
  for (const sym of allSymbols) {
    const target = targetBySymbol.get(sym) ?? 0;
    const net = netBySymbol.get(sym) ?? 0;
    const need = target - net;
    if (Math.abs(need) > 1e-9) opening.set(sym, need);
  }
  return opening;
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
