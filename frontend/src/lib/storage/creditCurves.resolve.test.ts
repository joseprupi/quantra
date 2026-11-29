import { describe, expect, it, vi } from 'vitest';

vi.mock('../api/crud', () => ({ creditCurves: {} }));
vi.mock('./backendEntityCache', () => ({
  createBackendEntityCache: () => ({ getAll: () => [], ensureLoaded: async () => [] }),
}));

import { resolveCreditCurve, CreditCurveNotPriceableError } from './creditCurves';

describe('resolveCreditCurve never reads browser storage', () => {
  it('manual points price on their explicit spreads', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    const out = resolveCreditCurve({
      id: 'cc', source: 'manual', recovery_rate: 0.4,
      points: [{ tenor_number: 5, tenor_time_unit: 'Years', spread: 0.012 }],
    }, '2026-01-15');
    expect(out.quotes?.[0].quoted_par_spread).toBe(0.012);
    expect(getItem).not.toHaveBeenCalled();
    getItem.mockRestore();
  });

  it('a legacy quote_book curve (ids, no spreads) raises an actionable error', () => {
    localStorage.setItem('quantra_quote_book', JSON.stringify([
      { id: 'EUR_CDS_5Y', series: [{ date: '2026-01-15', value: 0.02 }] },
    ]));
    expect(() => resolveCreditCurve({
      id: 'cc', name: 'Legacy', source: 'quote_book', recovery_rate: 0.4,
      points: [{ tenor_number: 5, tenor_time_unit: 'Years', quote_id: 'EUR_CDS_5Y' }],
    }, '2026-01-15')).toThrow(CreditCurveNotPriceableError);
    localStorage.clear();
  });
});
