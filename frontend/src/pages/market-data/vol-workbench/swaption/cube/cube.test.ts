import { describe, expect, it } from 'vitest';
import type { VolSurfaceSpec } from '../../../../../lib/storage/volSurfaces';
import {
  cubeFromSurface,
  cubeSheetBody,
  cubeToCsv,
  isAtmOnly,
  missingNodes,
  parseCubeText,
  parsePeriod,
  parseSpread,
  parseVol,
  quotedNodes,
  quotedRange,
  strikeText,
  surfaceFromCube,
  withVol,
} from './cube';

const META = { as_of_date: '2026-11-19', swap_index_id: 'EUR_SWAP_6M', volatility_type: 'Normal' as const };
const Y = (n: number) => ({ n, unit: 'Years' as const });

const LONG = `expiry,tenor,strike_bp,vol_bp
1Y,5Y,-50,74.1
1Y,5Y,ATM,71.8
1Y,5Y,+50,73.0
5Y,5Y,-50,70.0
5Y,5Y,0,68.5
5Y,5Y,50,69.4`;

describe('cube parsing', () => {
  it('reads periods, spreads and vols in a unit', () => {
    expect(parsePeriod('1Y')).toEqual(Y(1));
    expect(parsePeriod(' 6m ')).toEqual({ n: 6, unit: 'Months' });
    expect(parsePeriod('ATM')).toBeNull();
    expect(parseSpread('ATM')).toBe(0);
    expect(parseSpread('+50')).toBeCloseTo(0.005, 12);
    expect(parseSpread('-25bp')).toBeCloseTo(-0.0025, 12);
    expect(parseVol('72.5', 'bp')).toBeCloseTo(0.00725, 12);
    expect(parseVol('30', 'pct')).toBeCloseTo(0.3, 12);
    expect(parseVol('-1', 'bp')).toBeNull();
    expect(parseVol('', 'bp')).toBeNull();
  });

  it('reads the long format (one quote per line), sorted axes, header skipped', () => {
    const r = parseCubeText(LONG, META, 'bp');
    expect(r.format).toBe('long');
    expect(r.problems).toEqual([]);
    const c = r.cube!;
    expect(c.expiries).toEqual([Y(1), Y(5)]);
    expect(c.tenors).toEqual([Y(5)]);
    expect(c.strikes).toEqual([-0.005, 0, 0.005]);
    expect(c.vols[0][0][1]).toBeCloseTo(0.00718, 12);
    expect(c.vols[1][0][2]).toBeCloseTo(0.00694, 12);
    expect(missingNodes(c)).toEqual([]);
    expect(quotedNodes(c)).toHaveLength(6);
    expect(isAtmOnly(c)).toBe(false);
  });

  it('reads an ATM matrix (tenors across, expiries down) and leaves blanks empty', () => {
    const r = parseCubeText(',2Y,10Y\n1Y\t70.2\t71.8\n5Y\t68.0\t', META, 'bp');
    expect(r.format).toBe('matrix');
    const c = r.cube!;
    expect(isAtmOnly(c)).toBe(true);
    expect(c.vols).toEqual([[[0.00702], [0.00718]], [[0.0068], [null]]]);
    expect(missingNodes(c)).toEqual(['5Y × 10Y at ATM']);
  });

  it('names the unreadable lines', () => {
    const r = parseCubeText(`${LONG}\nX,5Y,0,70\n1Y,5Y,0,abc`, META, 'bp');
    expect(r.problems.map((p) => p.line)).toEqual([8, 9]);
    expect(r.problems[0].reason).toContain('"X" is not an expiry');
    expect(r.cube).not.toBeNull();
  });

  it('round-trips through the CSV export', () => {
    const c = parseCubeText(LONG, META, 'bp').cube!;
    const again = parseCubeText(cubeToCsv(c, 'bp'), META, 'bp').cube!;
    expect(again.strikes).toEqual(c.strikes);
    again.vols.flat(2).forEach((v, i) => expect(v).toBeCloseTo(c.vols.flat(2)[i] as number, 12));
  });

  it('edits a node (the cube lab) without touching the others', () => {
    const c = parseCubeText(LONG, META, 'bp').cube!;
    const e = withVol(c, 0, 0, 1, 0.0075);
    expect(e.vols[0][0][1]).toBe(0.0075);
    expect(c.vols[0][0][1]).toBeCloseTo(0.00718, 12);
    expect(e.vols[1]).toBe(c.vols[1]);
    expect(quotedRange(e, 0, 0)).toEqual({ lo: -0.005, hi: 0.005 });
    expect(strikeText(0, 'SpreadFromATM')).toBe('ATM');
    expect(strikeText(-0.0025, 'SpreadFromATM')).toBe('-25 bp');
  });
});

describe('cube ↔ surfaces', () => {
  it('a full cube becomes a smile cube; ATM only becomes an ATM matrix', () => {
    const c = parseCubeText(LONG, META, 'bp').cube!;
    const s = surfaceFromCube(c, 'eur cube', 'cube') as unknown as Record<string, any>;
    expect(s.base).toMatchObject({ shape: 'SmileCube3D', reference_date: '2026-11-19', volatility_type: 'Normal', calendar: 'TARGET' });
    expect(s.axes_strikes).toEqual([-0.005, 0, 0.005]);
    expect(s.strike_kind).toBe('SpreadFromATM');
    expect(s.smile_cube_vols).toBe(c.vols);
    expect(s.swap_index_id).toBe('EUR_SWAP_6M');
    const atm = parseCubeText(',2Y\n1Y,70\n5Y,68', META, 'bp').cube!;
    const m = surfaceFromCube(atm, 'atm', 'cube') as unknown as Record<string, any>;
    expect(m.base.shape).toBe('AtmMatrix2D');
    expect(m.grid).toEqual([[0.007], [0.0068]]);
  });

  it('SABR needs lognormal vols, three strikes and every node', () => {
    const n = parseCubeText(LONG, META, 'bp').cube!;
    expect(() => surfaceFromCube(n, 'x', 'sabr')).toThrow(/lognormal/);
    const ln = parseCubeText(LONG.replace('vol_bp', 'vol_pct'), { ...META, volatility_type: 'Lognormal' }, 'pct').cube!;
    const s = surfaceFromCube(ln, 'sabr', 'sabr', { betaFixed: true, betaValue: 0.5, vegaWeighted: false }) as unknown as Record<string, any>;
    expect(s.base.shape).toBe('SabrCalibrate');
    expect(s.sabr_market_vols).toBe(ln.vols);
    expect(s.sabr_calibration_options).toEqual({ beta_fixed: true, beta_value: 0.5, vega_weighted_smile_fit: false });
    const holed = withVol(ln, 0, 0, 0, null);
    expect(() => surfaceFromCube(holed, 'x', 'cube')).toThrow(/1 node\(s\) without a quote \(first: 1Y × 5Y at -50 bp\)/);
  });

  it('reads the quote grid of a saved smile cube, SABR calibration or ATM matrix; linked cells stay empty', () => {
    const spec = {
      id: 'swpt_cube',
      payload_type: 'SwaptionVolSpec',
      base: { reference_date: '2025-01-15', volatility_type: 'Normal', shape: 'SmileCube3D' },
      axes_expiries: [Y(1)],
      axes_tenors: [Y(5)],
      axes_strikes: [-0.005, 0, 0.005],
      strike_kind: 'SpreadFromATM',
      smile_cube_vols: [[[0.0084, { quoteId: 'Q' }, 0.0083]]],
    } as unknown as VolSurfaceSpec;
    const got = cubeFromSurface(spec, 'EUR_SWAP_6M')!;
    expect(got.linkedCells).toBe(1);
    expect(got.cube.vols).toEqual([[[0.0084, null, 0.0083]]]);
    expect(got.cube.as_of_date).toBe('2025-01-15');
    const constant = { id: 'c', payload_type: 'SwaptionVolSpec', base: { shape: 'Constant' } } as unknown as VolSurfaceSpec;
    expect(cubeFromSurface(constant, 'EUR_SWAP_6M')).toBeNull();
  });

  it('the option-sheet body of a cube', () => {
    const c = parseCubeText(LONG, META, 'bp').cube!;
    const b = cubeSheetBody(c, 'EUR cube', 'EUR', 'pasted');
    expect(b).toMatchObject({ name: 'EUR cube', kind: 'swaption_cube', currency: 'EUR', provenance: { source: 'pasted', license: 'unknown (user supplied)' } });
    expect(b.cube.vols).toBe(c.vols);
    expect(b.cube.displacement).toBeNull();
  });
});
