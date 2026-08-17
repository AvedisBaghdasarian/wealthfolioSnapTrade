import { describe, expect, it } from 'vitest';
import { mapPosition } from './sync';

describe('mapPosition', () => {
  it('maps a SnapTrade position to a Wealthfolio snapshot holding', () => {
    expect(
      mapPosition({
        instrument: {
          kind: 'stock',
          symbol: 'NVDA',
          raw_symbol: 'NVDA',
          description: 'NVIDIA Corporation',
          currency: 'USD',
          exchange: 'XNAS',
        },
        units: '12',
        cost_basis: '115',
        currency: 'USD',
      }),
    ).toEqual({
      symbol: 'NVDA',
      quantity: '12',
      currency: 'USD',
      averageCost: '115',
      exchangeMic: 'XNAS',
      instrumentType: 'stock',
      name: 'NVIDIA Corporation',
    });
  });

  it('falls back to quantity and raw symbol when needed', () => {
    expect(
      mapPosition({
        instrument: { raw_symbol: 'AAPL' },
        quantity: 5,
      }),
    ).toMatchObject({ symbol: 'AAPL', quantity: '5', currency: 'USD' });
  });

  it('skips positions without an instrument symbol or quantity', () => {
    expect(mapPosition({ instrument: { symbol: 'AAPL' } })).toBeNull();
    expect(mapPosition({ units: 2 })).toBeNull();
  });
});
