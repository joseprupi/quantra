import { describe, expect, it } from 'vitest';
import forwardsResult from './fixtures/synthetic_ndx_like_forwards_result.json';
import calibrateResult from './fixtures/synthetic_ndx_like_svi_calibrate_result.json';
import validateResult from './fixtures/synthetic_ndx_svi_validate_result.json';
import sheetExcerpt from './fixtures/synthetic_ndx_like_sheet_excerpt.json';
import {
  arbitragePoints,
  droppedByReason,
  expiryOverview,
  filterQuoteLines,
  fitMisses,
  forwardsCounts,
  gridSmiles,
  gridSurface,
  parseRefusal,
  pivotBands,
  returnedPayloads,
  rootsFor,
  simulationMisses,
  summarizeSheet,
  validationSmiles,
  verdictTone,
} from './mapping';
import type { CalibrateResult, ForwardExpiry, OptionQuoteSheet, ValidateResult } from './types';

const sheet = sheetExcerpt as OptionQuoteSheet;
const calib = calibrateResult as unknown as CalibrateResult;
const val = validateResult as unknown as ValidateResult;

describe('quotes', () => {
  it('summarises the sheet (lines, expiries, strike range, two-sided lines)', () => {
    const s = summarizeSheet(sheet);
    expect(s.lines).toBe(sheet.quotes.length);
    expect(s.expiries).toEqual(Array.from(new Set(sheet.quotes.map((q) => q.expiry))).sort());
    expect(s.strikeMin).toBe(Math.min(...sheet.quotes.map((q) => q.strike)));
    expect(s.strikeMax).toBe(Math.max(...sheet.quotes.map((q) => q.strike)));
    expect(s.twoSided).toBeLessThanOrEqual(s.lines);
  });

  it('per-expiry overview counts every line once', () => {
    const o = expiryOverview(sheet);
    expect(o.reduce((n, e) => n + e.lines, 0)).toBe(sheet.quotes.length);
    expect(o.map((e) => e.expiry)).toEqual([...o.map((e) => e.expiry)].sort());
  });

  it('filters by expiry and strike range', () => {
    const exp = sheet.quotes[0].expiry;
    const rows = filterQuoteLines(sheet, { expiry: exp, strikeMin: 20000, strikeMax: 26000 });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.expiry === exp && r.strike >= 20000 && r.strike <= 26000)).toBe(true);
  });

  it('lists the roots of an underlying on a date', () => {
    const items = [{ underlying: '^SYN', underlying_id: 'SYN', quote_dates: [{ quote_date: '2026-09-30', roots: [{ root: 'SYN', rows: 2, expiries: 1, first_expiry: '2026-10-16', last_expiry: '2026-10-16' }] }] }];
    expect(rootsFor(items, '^SYN', '2026-09-30').map((r) => r.root)).toEqual(['SYN']);
    expect(rootsFor(items, '^SYN', '2026-10-01')).toEqual([]);
  });
});

describe('forwards', () => {
  const expiries = forwardsResult.expiries as ForwardExpiry[];
  it('counts usable expiries and groups dropped lines by reason', () => {
    expect(forwardsCounts(expiries)).toEqual({ usable: 8, unusable: 0, total: 8 });
    const reasons = droppedByReason(expiries[0]);
    expect(reasons.reduce((n, r) => n + r.count, 0)).toBe(expiries[0].dropped!.length);
    expect(reasons[0].count).toBeGreaterThanOrEqual(reasons[reasons.length - 1].count);
  });
});

describe('calibrate', () => {
  it('reads one smile per grid expiry from the returned grid (row-major)', () => {
    const smiles = gridSmiles(calib);
    const sv = (calib.vol_surface_spec!.payload as { surface_vols: { n_rows: number; n_cols: number; values: number[] } }).surface_vols;
    expect(smiles).toHaveLength(sv.n_rows);
    expect(smiles[0].expiry).toBe(calib.grid_expiries![0]);
    expect(smiles[1].vols[0]).toBe(sv.values[sv.n_cols]);
    expect(smiles[0].strikes).toHaveLength(sv.n_cols);
    const surf = gridSurface(calib)!;
    expect(surf.z).toHaveLength(sv.n_rows);
    expect(surf.z[2][3]).toBe(sv.values[2 * sv.n_cols + 3]);
  });

  it('has no smiles when the grid is missing or inconsistent', () => {
    expect(gridSmiles({ expiries: [] })).toEqual([]);
    expect(gridSurface({ expiries: [] })).toBeNull();
  });

  it('lists the returned payloads with the calibration flag of each', () => {
    const payloads = returnedPayloads(calib);
    expect(payloads.map((p) => p.key)).toEqual(['vol_surface_spec', 'vol_surface_spec_svi']);
    expect(payloads[0].arbitrageFree).toBe(calib.arbitrage_free);
    expect(payloads[1].arbitrageFree).toBe(calib.arbitrage_free_svi);
  });
});

describe('validate', () => {
  it('pivots the band list into maturity rows x moneyness columns', () => {
    const t = pivotBands(val.fit!.bands);
    const cells = t.rows.reduce((n, r) => n + Object.keys(r.cells).length, 0);
    expect(cells).toBe(val.fit!.bands!.length);
    expect(t.columns[0].label.startsWith('<')).toBe(true);
    expect(t.columns[t.columns.length - 1].label.startsWith('≥')).toBe(true);
    expect(t.rows[0].label).toMatch(/^< /);
  });

  it('groups fit quotes into smiles by expiry with the MC vol alongside', () => {
    const smiles = validationSmiles(val.fit!.quotes, val.simulation!.quotes);
    expect(smiles.map((s) => s.expiry)).toEqual(val.expiries!.map((e) => e.expiry));
    const pts = smiles[0].points;
    expect(pts.map((p) => p.strike)).toEqual([...pts.map((p) => p.strike)].sort((a, b) => a - b));
    expect(pts.some((p) => p.mcVol !== undefined)).toBe(true);
    const total = smiles.reduce((n, s) => n + s.points.length, 0);
    expect(total).toBe(val.fit!.quotes!.length);
  });

  it('lists misses: fit outside the bid/ask, MC outside the noise', () => {
    expect(fitMisses(val.fit!.quotes)).toEqual([]);
    const mc = simulationMisses(val.simulation!.quotes);
    expect(mc.every((q) => q.within_noise === false)).toBe(true);
    expect(mc.length).toBe(val.simulation!.quotes!.filter((q) => q.within_noise === false).length);
  });

  it('reads the verdict word', () => {
    expect(verdictTone(val.fit!.verdict)).toBe('pass');
    expect(verdictTone(val.simulation!.verdict)).toBe('warn');
    expect(verdictTone('fail: 0 of 189')).toBe('fail');
    expect(verdictTone(undefined)).toBe('unknown');
  });

  it('flags nothing on an arbitrage-free surface', () => {
    expect(arbitragePoints(val.arbitrage)).toEqual([]);
  });

  it('locates refusals, slice breaches and violations', () => {
    const pts = arbitragePoints({
      arbitrage_free: false,
      local_vol_check: { refused: 3, points: 5025, first_refusal: 'negative local vol^2 at strike 9068.7 and time 0.0711; the black vol surface is not smooth enough' },
      svi_slices: [{ expiry: '2026-11-20', time: 0.14, butterfly_min_g: -0.002, butterfly_min_g_k: -0.4, calendar_min_dw: -1e-4, calendar_min_dw_k: 0.1 }],
      violations: ['butterfly at slice 2'],
      verdict: 'fail',
    });
    expect(pts.map((p) => p.kind)).toEqual(['refusal', 'butterfly', 'calendar', 'violation']);
    expect(pts[0]).toMatchObject({ strike: 9068.7, time: 0.0711 });
  });

  it('parses both QuantLib refusal wordings', () => {
    expect(parseRefusal('decreasing variance at strike 24000 between time 0.0515 and time 0.0516')).toEqual({ strike: 24000, time: 0.0515 });
    expect(parseRefusal('something else')).toEqual({});
  });
});
