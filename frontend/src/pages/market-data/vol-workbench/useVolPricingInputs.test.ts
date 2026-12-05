// The market of the swaption workbench: the forwarding curve follows the
// curve set's content (the curve built on the float index), not the order in
// which curve sets, curves or the index registry arrive. Synthetic curves only.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const { sets, indexLoad } = vi.hoisted(() => ({
  sets: { list: [] as any[] },
  indexLoad: { resolve: null as null | ((v: unknown) => void) },
}));

const swapPoint = (index: string) => ({ point_type: 'SwapHelper', point: { rate: 0.02, tenor: { n: 5, unit: 'Years' }, float_index: { id: index } } });
const oisPoint = (index: string) => ({ point_type: 'OISHelper', point: { rate: 0.02, tenor: { n: 5, unit: 'Years' }, overnight_index: { id: index } } });
const CURVES: Record<string, any> = {
  estr: { id: 'estr', name: 'EUR ESTR discount', role: 'discount', points: [oisPoint('ESTR')] },
  e6m: { id: 'e6m', name: 'EUR Euribor 6M forward', role: 'projection', points: [swapPoint('EURIBOR_6M')] },
  e3m: { id: 'e3m', name: 'EUR Euribor 3M forward', role: 'projection', points: [swapPoint('EURIBOR_3M')] },
  sofr: { id: 'sofr', name: 'USD SOFR discount', role: 'discount', points: [oisPoint('SOFR')] },
};
const set = (id: string, currency: string, refs: Array<[string, string]>) => ({
  id, name: `${id} set`, currency, curve_refs: refs.map(([curve_id, role], i) => ({ id: `${id}-${i}`, curve_id, role })),
});
const EUR = set('eur', 'EUR', [['estr', 'discount'], ['e6m', 'forward']]);
const EUR_DISC_ONLY = set('eur_d', 'EUR', [['estr', 'discount']]);
const EUR_3M = set('eur_3m', 'EUR', [['estr', 'discount'], ['e3m', 'forward']]);
const USD = set('usd', 'USD', [['sofr', 'discount']]);

vi.mock('../../../lib/storage/curveSets', () => ({
  getSavedCurveSets: () => sets.list,
  resolveCurveSetCurves: (cs: any) => (cs.curve_refs || []).map((r: any) => CURVES[r.curve_id]).filter(Boolean),
}));
vi.mock('../../../lib/storage/indices', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/storage/indices')>('../../../lib/storage/indices');
  const ibor = (id: string, n: number) => ({ id, type: 'IBOR', family: 'Euribor', tenor_number: n, tenor_time_unit: 'Months', fixing_days: 2, calendar: 'TARGET', business_day_convention: 'ModifiedFollowing', day_counter: 'Actual360', end_of_month: false, currency: 'EUR' });
  const all = [ibor('EURIBOR_3M', 3), ibor('EURIBOR_6M', 6), { id: 'ESTR', type: 'Overnight', overnight_name: 'ESTR', currency: 'EUR' }];
  // The registry arrives when the test says so (after the curve sets).
  return { ...actual, indexStore: { getAll: () => new Promise((resolve) => { indexLoad.resolve = () => resolve(JSON.parse(JSON.stringify(all))); }) } };
});

import { useVolPricingInputs } from './useVolPricingInputs';

async function mounted() {
  const hook = renderHook(() => useVolPricingInputs({ selectedSurfaceShape: 'SabrCalibrate' }));
  // Before the registry: no forwarding curve is chosen (no request can go out).
  expect(hook.result.current.forwardingCurveId).toBe('');
  expect(hook.result.current.marketReady).toBe(false);
  await act(async () => { indexLoad.resolve?.(undefined); });
  await waitFor(() => expect(hook.result.current.floatIndexId).toBe('EURIBOR_6M'));
  return hook;
}

beforeEach(() => { indexLoad.resolve = null; });

describe('useVolPricingInputs: swaption forwarding curve', () => {
  // Every order of the curve sets lands on the same set and the same curves.
  const orders = [
    [EUR],
    [EUR_DISC_ONLY, EUR],
    [USD, EUR_3M, EUR_DISC_ONLY, EUR],
    [EUR, USD, EUR_DISC_ONLY],
  ];
  for (const order of orders) {
    it(`forwards on the Euribor 6M curve with sets ${order.map((s) => s.id).join(', ')}`, async () => {
      sets.list = order;
      const { result } = await mounted();
      await waitFor(() => expect(result.current.selectedCurveSetId).toBe('eur'));
      expect(result.current.discountingCurveId).toBe('estr');
      expect(result.current.forwardingCurveId).toBe('e6m');
      expect(result.current.marketReady).toBe(true);
      expect(result.current.forwardingCurveNote).toBeNull();
    });
  }

  it('the user picks another set and back: the forwards follow the set, not the earlier pick', async () => {
    sets.list = [EUR_DISC_ONLY, EUR_3M, EUR];
    const { result } = await mounted();
    await waitFor(() => expect(result.current.forwardingCurveId).toBe('e6m'));
    act(() => result.current.setSelectedCurveSetId('eur_d'));
    expect(result.current.forwardingCurveId).toBe('estr');
    expect(result.current.forwardingCurveNote).toContain('has no curve that forwards EURIBOR_6M');
    expect(result.current.forwardingCurveNote).toContain('Forwards now use “EUR ESTR discount”.');
    act(() => result.current.setSelectedCurveSetId('eur_3m'));
    expect(result.current.forwardingCurveId).toBe('e3m');
    expect(result.current.forwardingCurveNote).toContain('Forwards now use “EUR Euribor 3M forward”.');
    act(() => result.current.setSelectedCurveSetId('eur'));
    expect(result.current.forwardingCurveId).toBe('e6m');
    expect(result.current.forwardingCurveNote).toBeNull();
  });

  it('a curve the user picks is kept for that set and said when it is not on the index', async () => {
    sets.list = [EUR];
    const { result } = await mounted();
    await waitFor(() => expect(result.current.forwardingCurveId).toBe('e6m'));
    act(() => result.current.setForwardingCurveId('estr'));
    expect(result.current.forwardingCurveId).toBe('estr');
    expect(result.current.forwardingCurveNote).toBe('Forwards use “EUR ESTR discount”, which is not built on EURIBOR_6M; “EUR Euribor 6M forward” is.');
    act(() => result.current.setFloatIndexId('EURIBOR_3M'));
    // Another float index: the user's pick was made for the other one.
    expect(result.current.forwardingCurveId).not.toBe('estr');
  });

  it('a saved market is restored as recorded', async () => {
    sets.list = [EUR_3M, EUR];
    const { result } = await mounted();
    act(() => result.current.restoreMarket({ curveSetId: 'eur', floatIndexId: 'EURIBOR_6M', discountingCurveId: 'estr', forwardingCurveId: 'e6m' }));
    await waitFor(() => expect(result.current.selectedCurveSetId).toBe('eur'));
    expect(result.current.forwardingCurveId).toBe('e6m');
    expect(result.current.discountingCurveId).toBe('estr');
  });
});
