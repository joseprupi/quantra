import { describe, expect, it } from 'vitest';
import {
  checkPricingDates,
  curveEntity,
  curveHasInlineRates,
  curveSetEntity,
  dateProblem,
  partitionByDate,
  volSurfaceEntity,
  withDate,
} from './dateCoherence';
import type { Curve, CurveSet } from './types';

const curve = (over: Partial<Curve>): Curve =>
  ({
    id: 'c1',
    name: 'EUR SABR example disc',
    currency: 'EUR',
    role: 'discount',
    day_counter: 'Actual365Fixed',
    interpolator: 'LogLinear',
    bootstrap_trait: 'Discount',
    reference_date: '2026-07-29',
    points: [],
    createdAt: '',
    updatedAt: '',
    ...over,
  }) as Curve;

const inlinePoint = { point_type: 'DepositHelper', point: { rate: 0.02 } } as never;
const quotePoint = { point_type: 'DepositHelper', point: { quote_id: 'GBP.X' } } as never;
// A value pinned to a calendar date: the curve only prices on its own date.
const datedPoint = { point_type: 'ZeroRatePoint', point: { date: '2027-12-01', zero_rate: 0.02 } } as never;

describe('dateProblem / partitionByDate', () => {
  it('flags entities dated after the as-of only', () => {
    expect(dateProblem('2026-07-29', '2026-02-09', 'the As-Of')).toBe('dated 2026-07-29, after the As-Of 2026-02-09');
    expect(dateProblem('2026-02-09', '2026-02-09', 'the As-Of')).toBeNull();
    expect(dateProblem(undefined, '2026-02-09', 'the As-Of')).toBeNull();
    expect(dateProblem(undefined, '2026-02-09', 'the As-Of', { requireDate: true })).toBe('no reference date');
  });

  it('keeps order within each group, usable first', () => {
    const items = [{ d: '2026-11-12' }, { d: '2026-02-09' }, { d: '2026-07-29' }, { d: '2025-01-15' }];
    const { usable, unusable } = partitionByDate(items, (x) => x.d, '2026-07-01', 'the As-Of');
    expect(usable.map((x) => x.d)).toEqual(['2026-02-09', '2025-01-15']);
    expect(unusable.map((x) => x.item.d)).toEqual(['2026-11-12', '2026-07-29']);
    expect(unusable[0].reason).toContain('after the As-Of 2026-07-01');
  });

  it('withDate appends the date when known', () => {
    expect(withDate('EUR SABR example disc', '2026-07-29')).toBe('EUR SABR example disc · 2026-07-29');
    expect(withDate('x', undefined)).toBe('x');
  });
});

describe('checkPricingDates', () => {
  it('lists curves with dated values that are dated after the as-of and suggests the latest date', () => {
    const check = checkPricingDates('2026-02-09', [
      curveEntity(curve({ name: 'disc', reference_date: '2026-07-29', points: [datedPoint] })),
      curveEntity(curve({ id: 'c2', name: 'fwd', reference_date: '2026-08-03', points: [datedPoint] })),
      curveEntity(curve({ id: 'c3', name: 'old', reference_date: '2026-01-01', points: [datedPoint] })),
      null,
    ]);
    expect(check.after.map((e) => e.name)).toEqual(['disc', 'fwd']);
    expect(check.suggestedAsOf).toBe('2026-08-03');
    expect(check.stale).toEqual([]);
  });

  it('notes inline-rate curves dated more than a year before the as-of, not MD-backed ones', () => {
    const check = checkPricingDates('2026-11-12', [
      curveEntity(curve({ name: 'SOFR example', reference_date: '2025-01-15', points: [inlinePoint] })),
      curveEntity(curve({ id: 'md', name: 'MD curve', reference_date: '2025-01-15', points: [quotePoint] })),
      curveEntity(curve({ id: 'y', name: 'year ago', reference_date: '2025-11-12', points: [inlinePoint] })),
    ]);
    expect(check.after).toEqual([]);
    expect(check.suggestedAsOf).toBeNull();
    expect(check.stale.map((e) => e.name)).toEqual(['SOFR example']);
  });

  it('collapses duplicates (single-curve mode) and ignores a missing or invalid as-of', () => {
    const disc = curveEntity(curve({ reference_date: '2026-07-29', points: [datedPoint] }));
    expect(checkPricingDates('2026-02-09', [disc, disc]).after).toHaveLength(1);
    expect(checkPricingDates('', [disc]).after).toEqual([]);
  });

  it('does not hold content the API anchors at the as-of (instrument curves, curve sets)', () => {
    const cs = { id: 'cs', name: 'EUR SABR example set', as_of_date: '2026-07-29' } as CurveSet;
    const check = checkPricingDates('2026-02-09', [
      curveSetEntity(cs),
      curveEntity(curve({ name: 'helper curve', reference_date: '2026-07-29', points: [inlinePoint] })),
      volSurfaceEntity({ id: 'EUR SABR cube', base: { reference_date: '2026-07-29' } }),
    ]);
    expect(check.after.map((e) => `${e.kind}:${e.name}`)).toEqual(['vol surface:EUR SABR cube']);
  });

  it('lists the anchored content dated after the as-of for a warning (not a hold)', () => {
    const check = checkPricingDates('2025-01-15', [curveEntity(curve({ name: 'EUR ESTR', reference_date: '2026-12-03', points: [inlinePoint] }))]);
    expect(check.after).toEqual([]);
    expect(check.anchoredAfter?.map((e) => `${e.name}:${e.date}`)).toEqual(['EUR ESTR:2026-12-03']);
    expect(checkPricingDates('2026-12-03', [curveEntity(curve({ name: 'EUR ESTR', reference_date: '2026-12-03', points: [inlinePoint] }))]).anchoredAfter).toBeUndefined();
  });
});

describe('curveHasInlineRates', () => {
  it('is false when every point references a quote', () => {
    expect(curveHasInlineRates(curve({ points: [quotePoint] }))).toBe(false);
    expect(curveHasInlineRates(curve({ points: [quotePoint, inlinePoint] }))).toBe(true);
  });
});
