import { describe, expect, it } from 'vitest';
import { isTradeOwnedName, pricedRowName, tradeOwnedName } from './saveGraphNaming';

describe('product save naming', () => {
  it('names the priced row after the trade record id, not the display name', () => {
    expect(pricedRowName('1790000000000_abc')).toBe('1790000000000_abc · priced');
  });

  it('gives trade-owned rows a unique generated name that is recognisable', () => {
    const a = tradeOwnedName('My CDS', 'credit');
    const b = tradeOwnedName('My CDS', 'credit');
    expect(a).not.toBe(b);
    expect(a.startsWith('My CDS · credit (')).toBe(true);
    expect(isTradeOwnedName(a)).toBe(true);
  });

  it('never treats a name the user typed as trade-owned', () => {
    expect(isTradeOwnedName('EURIBOR_6M')).toBe(false);
    expect(isTradeOwnedName('Example · EUR corporate senior (par spreads)')).toBe(false);
    expect(isTradeOwnedName(undefined)).toBe(false);
  });

  it('clips a very long trade name', () => {
    const name = tradeOwnedName('x'.repeat(200), 'index');
    expect(name.length).toBeLessThan(130);
  });
});
