// Validate response → chart series, on the engine's SYNTHETIC validate fixture
// (fixtures/README.md), which carries the bid/ask vols, the clamp edges and
// the scanned local vol grid (engine bd8a9c0). The "absent" cases strip those
// fields from a copy; the few grafted values (a refused point, a missing bid
// vol) are round test numbers, not market data.
import { describe, expect, it } from 'vitest';
import validateResult from './fixtures/synthetic_ndx_svi_validate_result.json';
import type { FitQuote, ValidateResult } from './types';
import {
  ATM_PASS_PTS,
  MC_NOISE_SE,
  atmSeries,
  bandHeatmap,
  bucketOf,
  clampFor,
  expiriesOf,
  filterResiduals,
  groupByBucket,
  hasSpreadVols,
  localVolHeatmap,
  maturityBuckets,
  mcPoints,
  rampColor,
  residualPoints,
  smileBand,
  spreadSegments,
} from './validationCharts';

const v = validateResult as unknown as ValidateResult;
const edges = v.inputs_echo!.maturity_edges!;
const buckets = maturityBuckets(edges);

describe('maturity buckets', () => {
  it('follow the echoed maturity edges, short to long, one colour each', () => {
    expect(edges).toEqual([0.083333333333, 0.25, 0.5, 1.0, 2.0]);
    expect(buckets.map((b) => b.label)).toEqual(['< 0.083y', '0.083y – 0.25y', '0.25y – 0.5y', '0.5y – 1y', '1y – 2y', '≥ 2y']);
    expect(new Set(buckets.map((b) => b.color)).size).toBe(buckets.length);
    expect(bucketOf(0.04, buckets).label).toBe('< 0.083y');
    expect(bucketOf(0.25, buckets).label).toBe('0.25y – 0.5y');
    expect(bucketOf(7, buckets).label).toBe('≥ 2y');
  });

  it('collapse to one bucket without edges', () => {
    const b = maturityBuckets(undefined);
    expect(b).toHaveLength(1);
    expect(bucketOf(3, b).key).toBe('all');
  });

  it('ramp runs from the first to the last stop', () => {
    expect(rampColor(0, 5)).toBe('#3e4989');
    expect(rampColor(4, 5)).toBe('#fde725');
  });
});

describe('residual map', () => {
  const points = residualPoints(v.fit!.quotes, buckets);

  it('maps every fit quote with the engine vol error in vol points', () => {
    expect(points).toHaveLength(v.fit!.quotes!.length);
    const q = v.fit!.quotes![0];
    const p = points[0];
    expect(p.expiry).toBe(q.expiry);
    expect(p.moneyness).toBe(q.moneyness);
    expect(p.errorPts).toBeCloseTo(q.vol_error! * 100, 15);
    expect(p.midVolPct).toBeCloseTo(q.market_vol! * 100, 12);
    expect(p.surfaceVolPct).toBeCloseTo(q.model_vol! * 100, 12);
    expect(p.inside).toBe(true);
    expect(p.bucket).toBe(bucketOf(q.time, buckets).key);
  });

  it('with the engine bid/ask vols: spread bars from bid vol − mid to ask vol − mid, in vol points', () => {
    expect(hasSpreadVols(v.fit!.quotes)).toBe(true);
    const q = v.fit!.quotes![0];
    expect(q.bid_vol).toBeDefined();
    expect(q.ask_vol).toBeDefined();
    const p = points[0];
    expect(p.spreadLo).toBeCloseTo((q.bid_vol! - q.market_vol!) * 100, 12);
    expect(p.spreadHi).toBeCloseTo((q.ask_vol! - q.market_vol!) * 100, 12);
    expect(p.bidVolPct).toBeCloseTo(q.bid_vol! * 100, 12);
    // every fit quote of the fixture is inside: its point lies on its bar
    expect(points.every((x) => x.spreadLo! <= x.errorPts! + 1e-9 && x.errorPts! <= x.spreadHi! + 1e-9)).toBe(true);
    const seg = spreadSegments(points);
    expect(seg.count).toBe(points.length);
    expect(seg.x.slice(0, 3)).toEqual([p.moneyness, p.moneyness, null]);
    expect(seg.y.slice(0, 3)).toEqual([p.spreadLo, p.spreadHi, null]);
  });

  it('a quote without a bid vol (zero bid) gets no bar; fields absent: no bars at all', () => {
    const qs = v.fit!.quotes!.slice(0, 3).map((q) => ({ ...q }));
    delete qs[1].bid_vol;
    const ps = residualPoints(qs, buckets);
    expect(ps[1].spreadLo).toBeNull();
    expect(ps[1].spreadHi).toBeNull();
    expect(ps[1].askVolPct).toBeCloseTo(qs[1].ask_vol! * 100, 12);
    expect(spreadSegments(ps).count).toBe(2);
    const bare = v.fit!.quotes!.map(({ bid_vol: _b, ask_vol: _a, ...q }) => q as FitQuote);
    expect(hasSpreadVols(bare)).toBe(false);
    const bp = residualPoints(bare, buckets);
    expect(bp.every((x) => x.spreadLo === null && x.spreadHi === null && x.bidVolPct === undefined)).toBe(true);
    expect(spreadSegments(bp)).toEqual({ x: [], y: [], count: 0 });
  });

  it('filters by expiry range, type and outside-only', () => {
    const exp = expiriesOf(points);
    expect(exp).toEqual(['2026-10-16', '2026-11-20']);
    expect(filterResiduals(points, { type: 'all', outsideOnly: false })).toHaveLength(points.length);
    const first = filterResiduals(points, { type: 'all', outsideOnly: false, expiryTo: exp[0] });
    expect(first.every((p) => p.expiry === exp[0])).toBe(true);
    expect(first.length).toBeGreaterThan(0);
    const puts = filterResiduals(points, { type: 'Put', outsideOnly: false });
    expect(puts.every((p) => p.type === 'Put')).toBe(true);
    // every fit quote of the fixture is inside the bid/ask
    expect(filterResiduals(points, { type: 'all', outsideOnly: true })).toHaveLength(0);
    const flipped = points.map((p, i) => (i === 0 ? { ...p, inside: false } : p));
    expect(filterResiduals(flipped, { type: 'all', outsideOnly: true })).toHaveLength(1);
  });

  it('groups by bucket × inside/outside, short to long, empty groups dropped', () => {
    const flipped = points.map((p, i) => (i === 0 ? { ...p, inside: false } : p));
    const groups = groupByBucket(flipped, buckets, 'inside', 'outside');
    expect(groups.reduce((n, g) => n + g.points.length, 0)).toBe(points.length);
    expect(groups[0].inside).toBe(true);
    expect(groups.some((g) => !g.inside && g.points.length === 1)).toBe(true);
    const order = groups.map((g) => buckets.indexOf(g.bucket));
    expect(order).toEqual(order.slice().sort((a, b) => a - b));
  });
});

describe('fit heatmap', () => {
  it('fit: percent inside, RMS (vol points) and count as text, null for absent cells', () => {
    const h = bandHeatmap(v.fit!.bands, 'fit')!;
    expect(h.y[0]).toBe('< 0.083333333333y');
    expect(h.x[0]).toBe('< 0.8');
    const cell = v.fit!.bands![0];
    expect(h.z[0][0]).toBe((100 * cell.inside!) / cell.count);
    expect(h.text[0][0]).toBe(`${(cell.rms_vol_error! * 100).toFixed(2)} · n ${cell.count}`);
    const cells = h.z.flat();
    expect(cells.filter((z) => z !== null)).toHaveLength(v.fit!.bands!.filter((b) => b.count > 0).length);
    expect(h.z.every((r) => r.length === h.x.length)).toBe(true);
  });

  it('Monte Carlo: percent within the noise', () => {
    const b = v.simulation!.bands!;
    const h = bandHeatmap(b, 'mc')!;
    const cell = b[0];
    expect(h.z[0][0]).toBe((100 * (cell.within_noise ?? cell.inside!)) / cell.count);
  });

  it('absent bands: no heatmap', () => {
    expect(bandHeatmap(undefined, 'fit')).toBeNull();
  });
});

describe('ATM error term structure', () => {
  it('one point per expiry, vol points, in expiry order', () => {
    const s = atmSeries(v.fit!.atm_error_per_expiry);
    expect(s.map((p) => p.expiry)).toEqual(['2026-10-16', '2026-11-20']);
    expect(s[0].errorPts).toBeCloseTo(v.fit!.atm_error_per_expiry![0].vol_error! * 100, 15);
    expect(ATM_PASS_PTS).toBe(0.5);
    expect(atmSeries(undefined)).toEqual([]);
  });
});

describe('Monte Carlo against the quotes', () => {
  const pts = mcPoints(v.simulation!.quotes, buckets);
  it('price error in standard errors and vol error in vol points, the engine noise flag as marker', () => {
    const q = v.simulation!.quotes![0];
    expect(pts).toHaveLength(v.simulation!.quotes!.length);
    expect(pts[0].ySe).toBeCloseTo(q.price_error! / q.standard_error!, 12);
    expect(pts[0].yPts).toBeCloseTo(q.vol_error! * 100, 12);
    expect(pts[0].inside).toBe(q.within_noise);
    expect(pts.filter((p) => !p.inside)).toHaveLength(v.simulation!.quotes!.filter((x) => x.within_noise === false).length);
    expect(MC_NOISE_SE).toBe(3.5);
  });
  it('absent MC vol (did not solve) or SE: null, never 0', () => {
    const q = { ...v.simulation!.quotes![0] };
    delete q.vol_error;
    delete q.mc_vol;
    delete q.standard_error;
    const [p] = mcPoints([q], buckets);
    expect(p.yPts).toBeNull();
    expect(p.ySe).toBeNull();
    expect(mcPoints(undefined, buckets)).toEqual([]);
  });
});

describe('bid/ask vol band, clamp edges, local vol grid', () => {
  const first = '2026-10-16';

  it('smile band: the engine bid/ask vols by strike, one run when every quote has both', () => {
    const qs = v.fit!.quotes!.filter((q) => q.expiry === first);
    const b = smileBand(v.fit!.quotes!.slice().reverse(), first)!;
    expect(b.quotes).toBe(qs.length);
    expect(b.withBoth).toBe(qs.length);
    expect(b.runs).toHaveLength(1);
    const sorted = qs.slice().sort((x, y) => x.strike - y.strike);
    expect(b.runs[0].strikes).toEqual(sorted.map((q) => q.strike));
    expect(b.runs[0].bid).toEqual(sorted.map((q) => q.bid_vol));
    expect(b.runs[0].ask).toEqual(sorted.map((q) => q.ask_vol));
    expect(b.runs[0].bid.every((x, i) => x < b.runs[0].ask[i])).toBe(true);
  });

  it('smile band: a quote without a bid vol splits the band; absent fields → null', () => {
    const qs = v.fit!.quotes!.filter((q) => q.expiry === first).sort((x, y) => x.strike - y.strike).map((q) => ({ ...q }));
    delete qs[4].bid_vol;
    const b = smileBand(qs, first)!;
    expect(b.runs.map((r) => r.strikes.length)).toEqual([4, qs.length - 5]);
    expect(b.withBoth).toBe(qs.length - 1);
    expect(smileBand(qs.map(({ bid_vol: _b, ask_vol: _a, ...q }) => q as FitQuote), first)).toBeNull();
    expect(smileBand(undefined, first)).toBeNull();
  });

  it('clamp edges: the engine per-expiry range of each expiry', () => {
    const edges = v.arbitrage!.clamp_edges!;
    expect(edges.map((e) => [e.scope, e.expiry])).toEqual([['PerExpiry', '2026-10-16'], ['PerExpiry', '2026-11-20']]);
    const c = clampFor(edges, first)!;
    expect(c).toEqual({ min: edges[0].strike_min, max: edges[0].strike_max, scope: 'PerExpiry' });
    expect(c.min!).toBeLessThan(c.max!);
    expect(clampFor(edges, '2026-11-20')!.min).toBe(edges[1].strike_min);
  });

  it('clamp edges: surface-wide fallback, open sides, none', () => {
    expect(clampFor(undefined, first)).toBeNull();
    expect(clampFor([], first)).toBeNull(); // an unclamped surface (constant vol)
    const edges = [
      { scope: 'PerExpiry', expiry: first, time: 0.04, strike_min: 100, strike_max: 200 },
      { scope: 'Surface', strike_min: 50 },
    ];
    expect(clampFor(edges, first)).toEqual({ min: 100, max: 200, scope: 'PerExpiry' });
    expect(clampFor(edges, '2026-11-20')).toEqual({ min: 50, max: undefined, scope: 'Surface' });
    expect(clampFor([{ scope: 'Surface' }], first)).toBeNull();
    // a Surface range repeated under other expiries still applies here
    expect(clampFor([{ scope: 'Surface', expiry: '2027-01-15', strike_min: 10, strike_max: 90 }], first)).toEqual({ min: 10, max: 90, scope: 'Surface' });
    // a PerExpiry range of another expiry does not
    expect(clampFor([{ scope: 'PerExpiry', expiry: '2027-01-15', strike_min: 10 }], first)).toBeNull();
  });

  it('local vol grid: one heatmap row per scan time, vols in percent, the engine minimum placed on its row', () => {
    const rows = v.arbitrage!.local_vol_grid!.rows;
    const check = v.arbitrage!.local_vol_check!;
    const h = localVolHeatmap(rows, check)!;
    expect(h.rows).toHaveLength(rows.length);
    expect(h.rows.map((r) => r.time)).toEqual(rows.map((r) => r.time));
    expect(h.rows[0].strikes).toHaveLength(201);
    expect(h.rows[0].volPct[0]).toBeCloseTo(rows[0].local_vols[0] * 100, 12);
    expect(h.points).toBe(rows.length * 201);
    expect(h.refused.strike).toEqual([]);
    // the fixture keeps the first rows only: the minimum (T 0.4656) sits on the nearest kept row
    expect(h.min).toEqual({ strike: check.min_local_variance_strike, row: rows.length - 1, time: check.min_local_variance_time, variance: check.min_local_variance });
  });

  it('local vol grid: refused points blank in the strip and listed; absent grid → null', () => {
    expect(localVolHeatmap(undefined)).toBeNull();
    expect(localVolHeatmap([])).toBeNull();
    const h = localVolHeatmap([
      { time: 0.2, strikes: [80, 120], local_vols: [0.3, 0.35], refused: [] },
      { time: 0.1, strikes: [90, 100, 110], local_vols: [0.2, 0, 0.25], refused: [1] },
    ], { min_local_variance: 0.04, min_local_variance_time: 0.1, min_local_variance_strike: 90 })!;
    expect(h.rows.map((r) => r.time)).toEqual([0.1, 0.2]);
    expect(h.rows[0].volPct).toEqual([20, null, 25]);
    expect(h.refused).toEqual({ strike: [100], row: [0], time: [0.1] });
    expect(h.min).toEqual({ strike: 90, row: 0, time: 0.1, variance: 0.04 });
    expect(h.points).toBe(5);
  });
});
