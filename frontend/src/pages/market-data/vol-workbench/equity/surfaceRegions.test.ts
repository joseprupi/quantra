import { describe, expect, it } from 'vitest';
import calibrateResult from './fixtures/synthetic_ndx_like_svi_calibrate_result.json';
import { gridSurface } from './mapping';
import { fittedRegions, surfaceView } from './surfaceRegions';
import type { CalibrateResult, SurfaceExpiry } from './types';

const line = (expiry: string, strike: number) => ({ expiry, strike });

describe('fitted region per expiry', () => {
  const expiries: SurfaceExpiry[] = [
    { expiry: '2026-11-13', usable: false, dropped_reason: 'no forward', dropped: [{ expiry: '2026-11-13', reason: 'no forward: the implied-forward fit dropped this expiry' }] },
    {
      expiry: '2026-11-20',
      usable: true,
      dropped: [
        { expiry: '2026-11-20', strike: 2400, reason: 'relative spread above max_relative_spread' },
        { expiry: '2026-11-20', strike: 2600, reason: 'relative spread above max_relative_spread' },
        { expiry: '2026-11-20', strike: 2500, reason: 'mid' }, // a hole inside the range does not shrink it
      ],
    },
    { expiry: '2026-11-27', usable: true },
    { expiry: '2026-12-04', usable: true, dropped: [{ expiry: '2026-12-04', strike: 2450, reason: 'x' }, { expiry: '2026-12-04', strike: 2550, reason: 'x' }] },
  ];
  const sheet = [
    ...[2400, 2435, 2500, 2560, 2600].map((k) => line('2026-11-20', k)),
    ...[2300, 2700].map((k) => line('2026-11-27', k)),
    ...[2450, 2550].map((k) => line('2026-12-04', k)),
    ...[2400, 2500].map((k) => line('2026-11-13', k)),
  ];

  it('sheet minus dropped → [min, max]; unusable expiries listed with the reason; nothing left → null', () => {
    const r = fittedRegions(expiries, sheet);
    expect(r.known).toBe(true);
    expect(r.ranges.get('2026-11-20')).toEqual({ lo: 2435, hi: 2560, source: 'sheet' });
    expect(r.ranges.get('2026-11-27')).toEqual({ lo: 2300, hi: 2700, source: 'sheet' });
    expect(r.ranges.get('2026-12-04')).toBeNull();
    expect(r.ranges.has('2026-11-13')).toBe(false);
    expect(r.unusable).toEqual([{ expiry: '2026-11-13', reason: 'no forward' }]);
  });

  it('the validate fit quotes refine the range when present', () => {
    const r = fittedRegions(expiries, sheet, [line('2026-11-27', 2350), line('2026-11-27', 2650), line('2026-11-27', 2400)]);
    expect(r.ranges.get('2026-11-27')).toEqual({ lo: 2350, hi: 2650, source: 'fit' });
    expect(r.ranges.get('2026-11-20')?.source).toBe('sheet');
  });

  it('no sheet and no fit quotes → unknown', () => {
    const r = fittedRegions(expiries, null, undefined);
    expect(r.known).toBe(false);
    expect(r.ranges.size).toBe(0);
    expect(r.unusable).toHaveLength(1);
  });
});

describe('surface view: masking of extrapolated nodes', () => {
  const strikes = [2000, 2250, 2500, 2750, 3000];
  const z = [
    [0.40, 0.30, 0.20, 0.25, 0.90],
    [0.38, 0.29, 0.21, 0.24, 0.80],
    [0.37, 0.28, 0.22, 0.23, 0.70],
  ];
  const grid = { strikes, expiries: ['2026-11-13', '2026-11-20', '2026-11-27'], z };
  const regions = fittedRegions(
    [
      { expiry: '2026-11-13', usable: false, dropped_reason: 'no forward' },
      { expiry: '2026-11-20', usable: true },
      { expiry: '2026-11-27', usable: true },
    ],
    [line('2026-11-20', 2250), line('2026-11-20', 2600), line('2026-11-27', 2400), line('2026-11-27', 2800)],
  );

  it('fitted nodes inside the range, extrapolated outside (+ the joining edge node), unusable rows omitted', () => {
    const v = surfaceView(grid, [0.0082, 0.0274, 0.0466], regions);
    expect(v.hasRegions).toBe(true);
    expect(v.omitted).toEqual([{ expiry: '2026-11-13', reason: 'no forward' }]);
    expect(v.rows.map((r) => r.expiry)).toEqual(['2026-11-20', '2026-11-27']);
    expect(v.rows.map((r) => r.time)).toEqual([0.0274, 0.0466]);
    expect(v.status[0]).toEqual(['extrapolated', 'fitted', 'fitted', 'extrapolated', 'extrapolated']);
    expect(v.fitted[0]).toEqual([null, 0.29, 0.21, null, null]);
    expect(v.extrapolated[0]).toEqual([0.38, 0.29, 0.21, 0.24, 0.80]);
    expect(v.status[1]).toEqual(['extrapolated', 'extrapolated', 'fitted', 'fitted', 'extrapolated']);
    expect(v.fitted[1]).toEqual([null, null, 0.22, 0.23, null]);
    expect(v.extrapolatedNodes).toBe(6);
    // The wing outlier (0.80) does not set the fitted vol range.
    expect(v.fittedVolRange).toEqual([0.21, 0.29]);
    expect(v.fittedStrikeRange).toEqual([2250, 2800]);
    // Edges at the quoted strikes, vol linear between the neighbouring nodes.
    expect(v.edges.lo.map((p) => p.strike)).toEqual([2250, 2400]);
    expect(v.edges.hi[0].strike).toBe(2600);
    expect(v.edges.hi[0].vol).toBeCloseTo(0.21 + 0.4 * (0.24 - 0.21), 12);
  });

  it('no region info → the grid as returned (every node "unknown", nothing extrapolated)', () => {
    const v = surfaceView(grid, [0, 1, 2], null);
    expect(v.hasRegions).toBe(false);
    expect(v.rows).toHaveLength(3);
    expect(v.fitted).toEqual(z);
    expect(v.extrapolated.flat().every((x) => x === null)).toBe(true);
    expect(v.extrapolatedNodes).toBe(0);
  });

  it('on the engine fixture: grid rows of the calibrate response get a region from the sheet', () => {
    const r = calibrateResult as unknown as CalibrateResult;
    const g = gridSurface(r)!;
    const sheet = r.expiries.flatMap((e) => [line(e.expiry, g.strikes[10]), line(e.expiry, g.strikes[30])]);
    const v = surfaceView(g, g.expiries.map((_, i) => i), fittedRegions(r.expiries, sheet));
    expect(v.rows).toHaveLength(g.expiries.length);
    expect(v.status[0].filter((s) => s === 'fitted')).toHaveLength(21);
  });
});
