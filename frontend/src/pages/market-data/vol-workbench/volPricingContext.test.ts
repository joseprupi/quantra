import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StoredIndexSpec } from '../../../lib/storage/indices';
import type { Curve } from '../../../lib/types';
import { buildVolPricingContext } from './volPricingContext';

const curve = (over: Partial<Curve> & { id: string }): Curve =>
  ({
    name: over.id,
    currency: 'EUR',
    role: 'discount',
    day_counter: 'Actual365Fixed',
    interpolator: 'LogLinear',
    bootstrap_trait: 'Discount',
    reference_date: '',
    points: [],
    createdAt: '',
    updatedAt: '',
    ...over,
  }) as Curve;

const euribor6m: StoredIndexSpec = {
  id: 'EURIBOR_6M',
  type: 'IBOR',
  family: 'Euribor',
  tenor_number: 6,
  tenor_time_unit: 'Months',
  fixing_days: 3,
  calendar: 'TARGET',
  business_day_convention: 'ModifiedFollowing',
  day_counter: 'Actual360',
  currency: 'EUR',
} as StoredIndexSpec;

const estr: StoredIndexSpec = {
  id: 'ESTR',
  type: 'Overnight',
  overnight_name: 'ESTR',
  fixing_days: 0,
  calendar: 'TARGET',
  day_counter: 'Actual360',
  currency: 'EUR',
} as StoredIndexSpec;

const unusedIndex: StoredIndexSpec = { ...euribor6m, id: 'EURIBOR_3M', tenor_number: 3 } as StoredIndexSpec;

const swapPoint = (quoteId?: string) => ({
  type: 'SwapHelper',
  point: { float_index: { id: 'EURIBOR_6M' }, ...(quoteId ? { quote_id: quoteId } : { rate: 0.03 }) },
});

const curves = [
  curve({ id: 'disc', points: [swapPoint('Q_5Y') as any], reference_date: '' }),
  curve({ id: 'infl', role: 'inflation' as Curve['role'], points: [] }),
];

beforeEach(() => {
  // A local quote book must NOT feed the request any more (quotes are
  // resolved server-side); keep one around to prove it is ignored.
  localStorage.clear();
  localStorage.setItem(
    'quantra_quote_book',
    JSON.stringify([{ id: 'Q_5Y', kind: 'Rate', series: [{ date: '2025-01-15', value: 0.022 }] }]),
  );
});
afterEach(() => localStorage.clear());

describe('buildVolPricingContext', () => {
  it('keeps yield curves with points, resolves referenced indices and builds the swap index from market conventions', async () => {
    const ctx = await buildVolPricingContext({
      pricingAsOfDate: '2025-01-15',
      curveFallbackReferenceDate: '2025-01-14',
      resolvedCurves: curves,
      swaption: { swapIndexId: 'EUR_SWAP_6M', floatIndexId: 'EURIBOR_6M' },
      loadIndices: async () => [euribor6m, estr, unusedIndex],
    });
    expect(ctx.droppedNonRateCurveIds).toEqual(['infl']);
    expect(ctx.pricing.as_of_date).toBe('2025-01-15');
    expect(ctx.pricing.curves).toHaveLength(1);
    expect((ctx.pricing.curves[0] as any).reference_date).toBe('2025-01-14');
    expect(ctx.pricing.indices.map((i: any) => i.id)).toEqual(['EURIBOR_6M']);
    // Curve quote ids are resolved by the orchestrator from the curves: no
    // client quote values, no `pricing.quotes` needed.
    expect(ctx.pricing.quotes).toBeUndefined();
    expect(ctx.floatIndex?.id).toBe('EURIBOR_6M');
    const swapIndex = ctx.pricing.swap_indices?.[0];
    expect(swapIndex?.kind).toBe('IborSwapIndex');
    // spot days = the index fixing days (3 here), not a hardcoded 2.
    expect(swapIndex?.spot_days).toBe(3);
    expect(swapIndex?.float_leg?.float_tenor).toEqual({ n: 6, unit: 'Months' });
    expect(swapIndex?.fixed_leg?.fixed_frequency).toBe('Annual');
    expect(swapIndex?.fixed_leg?.fixed_day_counter).toBe('Thirty360');
    expect(swapIndex?.fixed_leg?.fixed_calendar).toBe('TARGET');
    // Key order of the pricing block is stable (the sampler cache keys on it).
    expect(Object.keys(ctx.pricing)).toEqual(['as_of_date', 'curves', 'indices', 'swap_indices']);
  });

  it('sends the conventions it is given (user edits)', async () => {
    const usdLibor: StoredIndexSpec = {
      ...euribor6m,
      id: 'USD_LIBOR_3M',
      family: 'USDLibor',
      tenor_number: 3,
      calendar: 'UnitedStates',
      currency: 'USD',
      fixing_days: 2,
    } as StoredIndexSpec;
    const base = await buildVolPricingContext({
      pricingAsOfDate: '2025-01-15',
      curveFallbackReferenceDate: '2025-01-15',
      resolvedCurves: curves,
      swaption: { swapIndexId: 'USD_SWAP_3M', floatIndexId: 'USD_LIBOR_3M' },
      loadIndices: async () => [usdLibor],
    });
    const fixed = base.pricing.swap_indices?.[0].fixed_leg;
    expect(fixed?.fixed_frequency).toBe('Semiannual');
    expect(fixed?.fixed_calendar).toBe('UnitedStates');
    expect(base.pricing.swap_indices?.[0].float_leg?.float_tenor).toEqual({ n: 3, unit: 'Months' });

    const edited = await buildVolPricingContext({
      pricingAsOfDate: '2025-01-15',
      curveFallbackReferenceDate: '2025-01-15',
      resolvedCurves: curves,
      swaption: {
        swapIndexId: 'USD_SWAP_3M',
        floatIndexId: 'USD_LIBOR_3M',
        conventions: { ...base.swapIndexConventions!, fixed_frequency: 'Annual', fixed_day_counter: 'Actual360' },
      },
      loadIndices: async () => [usdLibor],
    });
    expect(edited.pricing.swap_indices?.[0].fixed_leg?.fixed_frequency).toBe('Annual');
    expect(edited.pricing.swap_indices?.[0].fixed_leg?.fixed_day_counter).toBe('Actual360');
  });

  it('omits swap indices without a swaption and sends extra quote ids WITHOUT values', async () => {
    const ctx = await buildVolPricingContext({
      pricingAsOfDate: '2025-01-15',
      curveFallbackReferenceDate: '2025-01-15',
      resolvedCurves: curves,
      extraQuoteIds: ['SPOT', '', 'MISSING', 'SPOT'],
      loadIndices: async () => [euribor6m],
    });
    expect(ctx.pricing.swap_indices).toBeUndefined();
    expect(ctx.floatIndex).toBeUndefined();
    expect(ctx.pricing.quotes).toEqual([{ id: 'SPOT' }, { id: 'MISSING' }]);
  });

  it('throws an actionable error when no yield curve has points', async () => {
    await expect(
      buildVolPricingContext({
        pricingAsOfDate: '2025-01-15',
        curveFallbackReferenceDate: '2025-01-15',
        resolvedCurves: [curves[1]],
        curveSetLabel: 'My set',
        loadIndices: async () => [],
      }),
    ).rejects.toThrow(/Curve set "My set" only contains non-yield or pointless curves \(infl\)/);
  });

  it('builds an OIS swap index with a 1-day float tenor for an overnight index', async () => {
    const ctx = await buildVolPricingContext({
      pricingAsOfDate: '2025-01-15',
      curveFallbackReferenceDate: '2025-01-15',
      resolvedCurves: curves,
      swaption: { swapIndexId: 'ESTR_OIS', floatIndexId: 'ESTR' },
      loadIndices: async () => [estr],
    });
    const def = ctx.pricing.swap_indices?.[0];
    expect(def?.kind).toBe('OisSwapIndex');
    expect(def?.float_leg?.float_tenor).toEqual({ n: 1, unit: 'Days' });
    expect(def?.fixed_leg?.fixed_day_counter).toBe('Actual360');
  });
});
