import { describe, expect, it } from 'vitest';
import type { VolSurfaceSpec } from '../../../../../lib/storage/volSurfaces';
import { fitResidualNodes, moneynessBucket, residualStats } from '../../pipeline/residuals';
import { parseCubeText } from './cube';
import {
  FORWARD_PROBE_ID,
  denseSpreads,
  expiryDates,
  firstSampleRequest,
  forwardsFromProbe,
  nodeSampleRequest,
  samplesOnSpreads,
  volsFromCubeResult,
  volsFromNodeResults,
} from './sampleCube';
import { cubeResidualNodes, cubeViewerGrid, sampleViewerGrid } from './viewerGrid';

const META = { as_of_date: '2026-11-19', swap_index_id: 'EUR_SWAP_6M', volatility_type: 'Normal' as const };
const CUBE = parseCubeText('1Y,5Y,-50,74\n1Y,5Y,0,72\n1Y,5Y,50,73\n5Y,5Y,-50,70\n5Y,5Y,0,68\n5Y,5Y,50,69', META, 'bp').cube!;
const MARKET = { pricing: { as_of_date: '2026-11-19', curves: [] }, swapIndexId: 'EUR_SWAP_6M', discountingCurveId: 'd', forwardingCurveId: 'f' };
const SMILE = { id: 'cube', base: { shape: 'SmileCube3D' }, strike_kind: 'SpreadFromATM' } as unknown as VolSurfaceSpec;
const SABR = { id: 'sabr', base: { shape: 'SabrCalibrate' } } as unknown as VolSurfaceSpec;
const WIRE = { id: 'wire' };

describe('reading a surface at the cube nodes', () => {
  it('a smile cube on spreads: the forward probe + the surface on SpreadFromATM in one request', () => {
    expect(samplesOnSpreads(SMILE)).toBe(true);
    expect(samplesOnSpreads(SABR)).toBe(false);
    const req = firstSampleRequest(WIRE, SMILE, CUBE, CUBE.strikes, MARKET) as any;
    expect(req.pricing.vol_surfaces).toHaveLength(2);
    expect(req.pricing.vol_surfaces[1].id).toBe(FORWARD_PROBE_ID);
    expect(req.pricing.vol_surfaces[1].payload.payload.vols.values).toHaveLength(2);
    expect(req.queries).toHaveLength(2);
    expect(req.queries[0]).toMatchObject({ vol_id: FORWARD_PROBE_ID, strike_grid: { axis: 'SpreadFromATM', strikes: [0] }, output_mode: 'Cube', discounting_curve_id: 'd', forwarding_curve_id: 'f' });
    expect(req.queries[1]).toMatchObject({ vol_id: 'cube', strike_grid: { axis: 'SpreadFromATM', strikes: CUBE.strikes } });
    expect(req.queries[1].expiry_grid.grid.tenors).toEqual(CUBE.expiries);
    expect(req.pricing.curves).toEqual([]);
  });

  it('an absolute-strike surface: probe first, then one SmileSlice per node at F + spread', () => {
    const req = firstSampleRequest(WIRE, SABR, CUBE, CUBE.strikes, MARKET) as any;
    expect(req.queries).toHaveLength(1);
    const forwards = forwardsFromProbe({ vol_id: FORWARD_PROBE_ID, atm_levels: [0.024, 0.027], expiries: ['2027-11-22', '2031-11-21'] }, 2, 1);
    expect(forwards).toEqual([[0.024], [0.027]]);
    expect(expiryDates({ vol_id: 'x', expiries: ['2027-11-22', '2031-11-21'] }, CUBE)).toEqual(['2027-11-22', '2031-11-21']);
    const { request, plan } = nodeSampleRequest(WIRE, SABR, { ...CUBE, volatility_type: 'Lognormal' }, [-0.03, 0, 0.005], forwards, MARKET);
    // -300 bp on a 2.4 % forward is a negative strike: dropped for lognormal vols.
    expect(plan).toEqual([{ i: 0, j: 0, spreads: [0, 0.005] }, { i: 1, j: 0, spreads: [0, 0.005] }]);
    const q = (request as any).queries;
    expect(q[1]).toMatchObject({ output_mode: 'SmileSlice', slice_expiry_index: 1, slice_tenor_index: 0, strike_grid: { axis: 'AbsoluteStrike' } });
    expect(q[1].strike_grid.strikes[0]).toBeCloseTo(0.027, 12);
    expect(q[1].strike_grid.strikes[1]).toBeCloseTo(0.032, 12);
    const vols = volsFromNodeResults([{ vol_id: 's', vols: [0.3, 0.29] }, { vol_id: 's', vols: [0.28, 0.27] }], plan, 2, 1, [-0.03, 0, 0.005]);
    expect(vols).toEqual([[[null, 0.3, 0.29]], [[null, 0.28, 0.27]]]);
  });

  it('refuses a probe with the wrong number of forwards and surfaces engine errors', () => {
    expect(() => forwardsFromProbe({ vol_id: 'p', atm_levels: [0.02] }, 2, 1)).toThrow(/1 forwards for 2 nodes/);
    expect(() => forwardsFromProbe({ vol_id: 'p', error: { error_message: 'no curve' } }, 2, 1)).toThrow(/no curve/);
    expect(() => volsFromCubeResult({ vol_id: 'c', vols: [1, 2] }, 2, 1, 3)).toThrow(/2 vols for 6 nodes/);
    expect(volsFromCubeResult({ vol_id: 'c', vols: [1, 2, 3, 4, 5, 6] }, 2, 1, 3)).toEqual([[[1, 2, 3]], [[4, 5, 6]]]);
  });

  it('a dense spread grid keeps the quoted spreads', () => {
    const d = denseSpreads([-0.005, 0.0003, 0.005], 25, 50).map((x) => Math.round(x * 1e6) / 1e2);
    expect(d[0]).toBe(-100);
    expect(d[d.length - 1]).toBe(100);
    expect(d).toContain(3);
    expect(d).toContain(0);
  });
});

describe('viewer grids and residuals', () => {
  const sample = {
    vols: [[[0.0075, 0.00725, 0.0073]], [[0.007, 0.0068, 0.0069]]],
    forwards: [[0.024], [0.027]],
    dates: ['2027-11-22', '2031-11-21'],
    spreads: [-0.005, 0, 0.005],
    requestIds: ['r1'],
    requests: [],
  };

  it('one tenor of a cube sample as the viewer grid; fitted region = the quoted spreads (bp)', () => {
    const narrow = { ...CUBE, vols: CUBE.vols.map((row, i) => row.map((s) => s.map((v, k) => (i === 1 && k === 0 ? null : v)))) };
    const { grid, regions, forwards } = cubeViewerGrid(sample, narrow, 0);
    expect(grid.strikes).toEqual([-50, 0, 50]);
    expect(grid.expiries).toEqual(sample.dates);
    expect(grid.z[1]).toEqual([0.007, 0.0068, 0.0069]);
    expect(regions.ranges.get('2027-11-22')).toEqual({ lo: -50, hi: 50, source: 'sheet' });
    expect(regions.ranges.get('2031-11-21')).toEqual({ lo: 0, hi: 50, source: 'sheet' });
    expect(forwards.get('2031-11-21')).toBe(0.027);
  });

  it('model − quote at every quoted node, RMSE and the ATM error', () => {
    const nodes = cubeResidualNodes(CUBE, sample);
    expect(nodes).toHaveLength(6);
    expect(nodes[1]).toMatchObject({ row: '1Y', col: '5Y', strike: 'ATM', atm: true, quote: 0.0072, model: 0.00725 });
    const st = residualStats(nodes);
    expect(st.n).toBe(6);
    // residuals in bp: +1, +0.5, 0, 0, 0, 0
    expect((st.rmse as number) * 1e4).toBeCloseTo(Math.sqrt((1 + 0.25) / 6), 9);
    expect((st.worst[0].residual) * 1e4).toBeCloseTo(1, 9);
    expect(st.cells.rows).toEqual(['1Y', '5Y']);
    expect(st.cells.cols).toEqual(['5Y']);
    expect(st.atm).toHaveLength(1);
    expect(st.atm[0].y.map((r) => Math.round(r * 1e6) / 1e2)).toEqual([0.5, 0]);
  });

  it('a sampler result: across strikes at a tenor, or across tenors with one strike', () => {
    const cube = { vol_id: 's', n_expiries: 2, n_tenors: 2, n_strikes: 2, expiries: ['2026-12-01', '2027-12-01'], strikes: [-0.005, 0.005], tenors: [{ n: 5, unit: 8 }, { n: 6, unit: 5 }] as never, vols: [1, 2, 3, 4, 5, 6, 7, 8] };
    const s = sampleViewerGrid(cube, 1, true)!;
    expect(s.mode).toBe('strike');
    expect(s.grid.strikes).toEqual([-50, 50]);
    expect(s.grid.z).toEqual([[3, 4], [7, 8]]);
    const atm = { ...cube, n_strikes: 1, strikes: [0.02], vols: [1, 2, 3, 4] };
    const t = sampleViewerGrid(atm, 0, false)!;
    expect(t.mode).toBe('tenor');
    expect(t.grid.strikes).toEqual([5, 0.5]);
    expect(t.grid.z).toEqual([[1, 2], [3, 4]]);
    expect(sampleViewerGrid({ vol_id: 'x', n_expiries: 1, n_tenors: 1, n_strikes: 1, expiries: ['2026-12-01'], tenors: [{ n: 5, unit: 8 }] as never, vols: [1] }, 0, false)).toBeNull();
  });

  it('equity residual nodes: moneyness buckets, ATM nearest K/F = 1', () => {
    expect(moneynessBucket(0.7, [0.8, 1.2])).toBe('< 0.80');
    expect(moneynessBucket(1, [0.8, 1.2])).toBe('0.80–1.20');
    expect(moneynessBucket(1.3, [0.8, 1.2])).toBe('≥ 1.20');
    const nodes = fitResidualNodes([
      { expiry: '2026-12-18', time: 0.08, strike: 95, moneyness: 0.95, market_vol: 0.2, model_vol: 0.21 },
      { expiry: '2026-12-18', time: 0.08, strike: 101, moneyness: 1.01, market_vol: 0.19, model_vol: 0.19 },
      { expiry: '2026-12-18', time: 0.08, strike: 130, moneyness: 1.3 },
    ], [0.9, 1.1]);
    expect(nodes).toHaveLength(2);
    expect(nodes.map((n) => n.atm)).toEqual([false, true]);
    expect(nodes[0].col).toBe('0.90–1.10');
    expect(residualStats(nodes).maxAbs).toBeCloseTo(0.01, 12);
  });
});
