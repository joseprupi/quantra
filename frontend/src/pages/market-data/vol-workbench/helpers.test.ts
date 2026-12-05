import { describe, expect, it } from 'vitest';
import type { Curve, CurveSet } from '../../../lib/types';
import {
  curvesForwardingIndex,
  missingForwardingCurveNote,
  pickCurveSetForIndex,
  pickDiscountingCurve,
  pickForwardingCurve,
  backfillSurfaceAxesFromLegacy,
  bpToStrike,
  buildCubeGeometry,
  buildFittedSmileNodes,
  buildSabrFittedCsv,
  buildSabrParamsCsv,
  createDraftSurfaceSpec,
  csvNameSlug,
  cubeToNodesMatrix,
  DRAFT_SURFACE_ID,
  expiryLabelToYears,
  nodesMatrixToCube,
  pickDefaultFloatIndex,
  swapIndexCurrency,
  rateFloatIndexOptions,
  strikeToBp,
  swapIndexIdForIndex,
  validateNewSurfaceName,
  seedSmileCubeSurface,
  remapCubeStrikes,
  unsupportedSurfaceReason,
  DEFAULT_SMILE_CUBE_SPREADS,
} from './helpers';
import { haganLognormalVol } from '../../../lib/sabr';
import type { SwaptionVolDiagnostics, VolSurfaceSampleResult } from '../../../lib/quantra-types';
import type { VolSurfaceSpec } from '../../../lib/storage/volSurfaces';
import type { StoredIndexSpec } from '../../../lib/storage/indices';

// Demo-shaped index registry: an inflation index (EUHICP_YY) plus real rate
// indices, INCLUDING two IBOR tenors (1M, 6M). Ordered so the inflation index
// is FIRST and the WRONG-tenor IBOR (EURIBOR_1M) precedes the coherent one —
// this reproduces both bugs: `[0]` auto-selecting inflation, and a naive
// "first IBOR" picking EURIBOR_1M (which is incoherent with EUR_SWAP_6M and
// has no forwarding curve → "Unknown index id" → empty surface).
function idx(
  id: string,
  type: StoredIndexSpec['type'],
  tenor?: { n: number; unit: string },
  currency?: string,
): StoredIndexSpec {
  return {
    id,
    type,
    currency,
    tenor_number: tenor?.n,
    tenor_time_unit: tenor?.unit,
    fixing_days: 2,
    calendar: 'TARGET',
    day_counter: 'Actual360',
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  };
}

// Real seeded shape: family-named ids (EURIBOR_*) carry currency="EUR", so
// the swap-index derivation must yield EUR_SWAP_6M (not EURIBOR_SWAP_6M).
const DEMO_INDICES: StoredIndexSpec[] = [
  idx('EUHICP_YY', 'Inflation', undefined, 'EUR'),
  idx('EURIBOR_1M', 'IBOR', { n: 1, unit: 'Months' }, 'EUR'),
  idx('ESTR', 'Overnight', undefined, 'EUR'),
  idx('EURIBOR_6M', 'IBOR', { n: 6, unit: 'Months' }, 'EUR'),
];

describe('rateFloatIndexOptions', () => {
  it('excludes non-rate (inflation) indices, keeps IBOR + Overnight', () => {
    const options = rateFloatIndexOptions(DEMO_INDICES);
    expect(options).not.toContain('EUHICP_YY');
    expect(options).toEqual(['EURIBOR_1M', 'ESTR', 'EURIBOR_6M']);
  });

  it('returns empty when only inflation indices exist', () => {
    expect(rateFloatIndexOptions([idx('EUHICP_YY', 'Inflation')])).toEqual([]);
  });
});

describe('swapIndexIdForIndex', () => {
  it('derives CCY_SWAP_<tenor> from the index currency, not the family-named id prefix', () => {
    // EURIBOR_6M.split('_')[0] === "EURIBOR"; using currency yields "EUR".
    expect(swapIndexIdForIndex(idx('EURIBOR_6M', 'IBOR', { n: 6, unit: 'Months' }, 'EUR'))).toBe('EUR_SWAP_6M');
    expect(swapIndexIdForIndex(idx('EURIBOR_1M', 'IBOR', { n: 1, unit: 'Months' }, 'EUR'))).toBe('EUR_SWAP_1M');
  });

  it('falls back to the id prefix when no currency is set', () => {
    expect(swapIndexIdForIndex(idx('USD_3M', 'IBOR', { n: 3, unit: 'Months' }))).toBe('USD_SWAP_3M');
  });

  it('derives the <id>_OIS id for Overnight indices', () => {
    expect(swapIndexIdForIndex(idx('ESTR', 'Overnight', undefined, 'EUR'))).toBe('ESTR_OIS');
  });
});

describe('pickDefaultFloatIndex', () => {
  it('auto-selects the IBOR COHERENT with the active swap index (EUR_SWAP_6M ⇒ EURIBOR_6M)', () => {
    const options = rateFloatIndexOptions(DEMO_INDICES);
    const picked = pickDefaultFloatIndex(DEMO_INDICES, options, 'EUR_SWAP_6M');
    expect(picked).toBe('EURIBOR_6M');
    expect(picked).not.toBe('EURIBOR_1M');
    expect(picked).not.toBe('EUHICP_YY');
  });

  it('honors a different swap-index tenor (EUR_SWAP_1M ⇒ EURIBOR_1M)', () => {
    const options = rateFloatIndexOptions(DEMO_INDICES);
    expect(pickDefaultFloatIndex(DEMO_INDICES, options, 'EUR_SWAP_1M')).toBe('EURIBOR_1M');
  });

  it('falls back to prefer-IBOR when no swap index is supplied, never inflation', () => {
    const options = rateFloatIndexOptions(DEMO_INDICES);
    const picked = pickDefaultFloatIndex(DEMO_INDICES, options);
    expect(picked).toBe('EURIBOR_1M'); // first IBOR in registry order
    expect(picked).not.toBe('EUHICP_YY');
  });

  it('never picks an index in another currency than the swap index', () => {
    const options = rateFloatIndexOptions(DEMO_INDICES);
    expect(pickDefaultFloatIndex(DEMO_INDICES, options, 'USD_SWAP_3M')).toBeUndefined();
    // A USD index stored with the wrong currency is still never USD's default,
    // and a correctly stored one is EUR_SWAP_6M's only if nothing in EUR fits.
    const usd = idx('USD_LIBOR_6M', 'IBOR', { n: 6, unit: 'Months' }, 'USD');
    const all = [usd, ...DEMO_INDICES];
    expect(pickDefaultFloatIndex(all, rateFloatIndexOptions(all), 'EUR_SWAP_6M')).toBe('EURIBOR_6M');
    expect(pickDefaultFloatIndex(all, rateFloatIndexOptions(all), 'USD_SWAP_6M')).toBe('USD_LIBOR_6M');
  });

  it('falls back to a same-currency IBOR, then Overnight, when nothing matches the tenor', () => {
    const options = rateFloatIndexOptions(DEMO_INDICES);
    expect(pickDefaultFloatIndex(DEMO_INDICES, options, 'EUR_SWAP_3M')).toBe('EURIBOR_1M');
    const indices = [idx('EUHICP_YY', 'Inflation'), idx('ESTR', 'Overnight', undefined, 'EUR')];
    expect(pickDefaultFloatIndex(indices, rateFloatIndexOptions(indices), 'EUR_SWAP_6M')).toBe('ESTR');
  });

  it('several coherent indices (an example and a copy of it): the oldest', () => {
    const copy = { ...idx('EURIBOR_6M_BOOKS', 'IBOR', { n: 6, unit: 'Months' }, 'EUR'), createdAt: '2026-01-01T00:00:00Z' };
    const all = [copy, ...DEMO_INDICES];
    expect(pickDefaultFloatIndex(all, rateFloatIndexOptions(all), 'EUR_SWAP_6M')).toBe('EURIBOR_6M');
  });

  it('reads an OIS swap index currency from its overnight index', () => {
    const indices = [idx('SOFR', 'Overnight', undefined, 'USD'), ...DEMO_INDICES];
    expect(swapIndexCurrency('SOFR_OIS', indices)).toBe('USD');
    expect(swapIndexCurrency('EUR_SWAP_6M', indices)).toBe('EUR');
    expect(pickDefaultFloatIndex(indices, rateFloatIndexOptions(indices), 'SOFR_OIS')).toBe('SOFR');
  });

  it('returns undefined when no rate index exists', () => {
    const indices = [idx('EUHICP_YY', 'Inflation')];
    expect(pickDefaultFloatIndex(indices, rateFloatIndexOptions(indices))).toBeUndefined();
  });
});

describe('expiryLabelToYears', () => {
  it('parses ISO date using asOfDate year fraction', () => {
    const y = expiryLabelToYears('2026-03-16', '2026-02-15');
    expect(y).toBeGreaterThan(0.07);
    expect(y).toBeLessThan(0.09);
  });

  it('parses period tenor labels', () => {
    expect(expiryLabelToYears('6M', '2026-02-15')).toBeCloseTo(0.5, 10);
  });
});

describe('backfillSurfaceAxesFromLegacy', () => {
  // An older saved surface: SmileCube3D with legacy
  // `expiries`/`tenors: number[]` (years) including the fractional 1/12
  // (1 month) and no `axes_*` arrays.
  const legacySmileCube: VolSurfaceSpec = {
    id: 'swaptvol_dense_clone',
    payload_type: 'SwaptionVolSpec',
    base: { shape: 'SmileCube3D', volatility_type: 'Normal', constant_vol: 0.0072 },
    expiries: [1 / 12, 0.25, 1, 5],
    tenors: [1, 5, 10],
    grid: [],
  };

  it('seeds axes_expiries and axes_tenors from legacy years arrays for SmileCube', () => {
    const seeded = backfillSurfaceAxesFromLegacy(legacySmileCube, 'SmileCube');
    expect(seeded).not.toBeNull();
    expect(seeded!.axes_expiries).toEqual([
      // 1/12 year → 1 month, integer-`n` per quantra_Period.n contract
      { n: 1, unit: 'Months' },
      { n: 3, unit: 'Months' },
      { n: 1, unit: 'Years' },
      { n: 5, unit: 'Years' },
    ]);
    expect(seeded!.axes_tenors).toEqual([
      { n: 1, unit: 'Years' },
      { n: 5, unit: 'Years' },
      { n: 10, unit: 'Years' },
    ]);
  });

  it('returns null when the surface already has axes_* populated (idempotent)', () => {
    const alreadyMigrated: VolSurfaceSpec = {
      ...legacySmileCube,
      axes_expiries: [{ n: 1, unit: 'Months' }],
      axes_tenors: [{ n: 5, unit: 'Years' }],
    };
    expect(backfillSurfaceAxesFromLegacy(alreadyMigrated, 'SmileCube')).toBeNull();
  });

  it('seeds only the missing axis when one is already populated', () => {
    const partial: VolSurfaceSpec = {
      ...legacySmileCube,
      axes_expiries: [{ n: 6, unit: 'Months' }],
    };
    const seeded = backfillSurfaceAxesFromLegacy(partial, 'AtmMatrix');
    expect(seeded).not.toBeNull();
    expect(seeded!.axes_expiries).toEqual([{ n: 6, unit: 'Months' }]);
    expect(seeded!.axes_tenors).toEqual([
      { n: 1, unit: 'Years' },
      { n: 5, unit: 'Years' },
      { n: 10, unit: 'Years' },
    ]);
  });

  it('returns null when neither axes nor legacy fields are populated', () => {
    const empty: VolSurfaceSpec = {
      id: 'empty',
      payload_type: 'SwaptionVolSpec',
      base: { shape: 'AtmMatrix2D' },
    };
    expect(backfillSurfaceAxesFromLegacy(empty, 'AtmMatrix')).toBeNull();
  });

  it('also backfills axes for SabrCalibrate surfaces (Step 4 editor mount)', () => {
    // Mirrors the path opened by Step 4: a SabrCalibrate surface whose
    // user-supplied legacy axes are years-as-numbers should re-hydrate as
    // integer-`n` Periods so the cube editor can lay out (expiries × tenors
    // × strikes) correctly without forcing the user to retype axes.
    const legacyCalibrate: VolSurfaceSpec = {
      id: 'sabr_cal_legacy',
      payload_type: 'SwaptionVolSpec',
      base: { shape: 'SabrCalibrate', volatility_type: 'Lognormal' },
      expiries: [1 / 12, 1, 5],
      tenors: [5, 10],
    };
    const seeded = backfillSurfaceAxesFromLegacy(legacyCalibrate, 'SabrCalibrate');
    expect(seeded).not.toBeNull();
    expect(seeded!.axes_expiries).toEqual([
      { n: 1, unit: 'Months' },
      { n: 1, unit: 'Years' },
      { n: 5, unit: 'Years' },
    ]);
    expect(seeded!.axes_tenors).toEqual([
      { n: 5, unit: 'Years' },
      { n: 10, unit: 'Years' },
    ]);
  });
});

describe('buildCubeGeometry', () => {
  it('builds x/y/z arrays with expected dimensions', () => {
    const sample: VolSurfaceSampleResult = {
      vol_id: 'test',
      expiries: ['1M', '6M'],
      tenors: [{ n: 1, unit: 'Years' }, { n: 5, unit: 'Years' }, { n: 10, unit: 'Years' }],
      strikes: [-0.01, 0.0],
      n_expiries: 2,
      n_tenors: 3,
      n_strikes: 2,
      vols: [
        0.01, 0.011, 0.012, 0.013, 0.014, 0.015,
        0.016, 0.017, 0.018, 0.019, 0.02, 0.021,
      ],
    };
    const g = buildCubeGeometry(sample, 1, 'decimal', '2026-02-15');
    expect(g.ok).toBe(true);
    if (!g.ok) return;
    expect(g.x.length).toBe(3);
    expect(g.y.length).toBe(2);
    expect(g.z.length).toBe(2);
    expect(g.z[0].length).toBe(3);
  });
});

describe('cubeToNodesMatrix / nodesMatrixToCube', () => {
  const cube = [
    [
      [0.30, 0.25, 0.28],
      [0.29, 0.24, 0.27],
    ],
    [
      [0.28, 0.23, 0.26],
      [0.27, 0.22, 0.25],
    ],
  ];

  it('projects the cube row-major: row = expiry * nT + tenor, col = strike', () => {
    const m = cubeToNodesMatrix(cube, 2, 2, 3);
    expect(m).toHaveLength(4);
    expect(m[0]).toEqual([0.30, 0.25, 0.28]); // (e0, t0)
    expect(m[1]).toEqual([0.29, 0.24, 0.27]); // (e0, t1)
    expect(m[2]).toEqual([0.28, 0.23, 0.26]); // (e1, t0)
    expect(m[3]).toEqual([0.27, 0.22, 0.25]); // (e1, t1)
  });

  it('coerces null cells (JSON-round-tripped NaN) to NaN literals', () => {
    const withNull = JSON.parse(JSON.stringify(cube)) as unknown[][][];
    withNull[1][0][2] = null;
    const m = cubeToNodesMatrix(withNull as never, 2, 2, 3);
    expect(Number.isNaN(m[2][2])).toBe(true);
    // Quote cells survive the projection.
    withNull[0][0][0] = { quoteId: 'Q1' };
    const m2 = cubeToNodesMatrix(withNull as never, 2, 2, 3);
    expect(m2[0][0]).toEqual({ quoteId: 'Q1' });
  });

  it('round-trips through nodesMatrixToCube', () => {
    const m = cubeToNodesMatrix(cube, 2, 2, 3);
    const back = nodesMatrixToCube(m, 2, 2, 3);
    expect(back).toEqual(cube);
  });

  it('fills missing rows/cells with NaN when rebuilding the cube', () => {
    const back = nodesMatrixToCube([[0.3]], 2, 2, 3);
    expect(back[0][0][0]).toBe(0.3);
    expect(Number.isNaN(back[0][0][1] as number)).toBe(true);
    expect(Number.isNaN(back[1][1][2] as number)).toBe(true);
  });
});

describe('createDraftSurfaceSpec / validateNewSurfaceName', () => {
  it('builds a Swaption draft with the placeholder id and the old-create defaults', () => {
    const draft = createDraftSurfaceSpec('Swaption', '2026-02-15');
    expect(draft.id).toBe(DRAFT_SURFACE_ID);
    expect(draft.payload_type).toBe('SwaptionVolSpec');
    expect(draft.base.shape).toBe('Constant');
    expect(draft.base.constant_vol).toBe(0.01);
    expect(draft.base.volatility_type).toBe('Normal');
    expect(draft.base.reference_date).toBe('2026-02-15');
    expect(draft.base.calendar).toBe('TARGET');
  });

  it('builds an EquityBlack draft with equity defaults', () => {
    const draft = createDraftSurfaceSpec('EquityBlack', '2026-02-15');
    expect(draft.payload_type).toBe('BlackVolSpec');
    expect(draft.base.calendar).toBe('NullCalendar');
    expect(draft.base.constant_vol).toBe(0.2);
    expect(draft.base.volatility_type).toBeUndefined();
    expect(draft.strikes).toEqual([80, 100, 120]);
  });

  it('rejects empty, reserved, and colliding names; accepts a fresh one', () => {
    expect(validateNewSurfaceName('', [])).toMatch(/Enter a surface name/);
    expect(validateNewSurfaceName('   ', [])).toMatch(/Enter a surface name/);
    expect(validateNewSurfaceName(DRAFT_SURFACE_ID, [])).toMatch(/reserved/);
    expect(validateNewSurfaceName('my surface', ['my surface'])).toMatch(/already exists/);
    expect(validateNewSurfaceName('EUR SABR cube', ['other'])).toBeNull();
  });
});

// A 1x2-node SabrCalibrate diagnostics + surface pair shared by the fitted
// smile / CSV tests below. Periods use the NUMERIC FlatBuffers TimeUnit enum
// exactly as /v1/calibrate-swaption-vol echoes them ({n:1, unit:8} = 1 Year).
const FITTED_DIAG: SwaptionVolDiagnostics = {
  vol_id: 's',
  kind: 'SabrCalibrate',
  expiries: [{ n: 1, unit: 8 }],
  tenors: [{ n: 2, unit: 8 }, { n: 5, unit: 8 }],
  n_expiries: 1,
  n_tenors: 2,
  forward_per_node: [0.03, 0.032],
  atm_vol_per_node: [0.3504, 0.34],
  time_to_expiry_per_node: [1.0, 1.0],
  alpha_per_node: [0.06, 0.062],
  beta_per_node: [0.5, 0.5],
  rho_per_node: [-0.25, -0.2],
  nu_per_node: [0.45, 0.4],
  calibration: { per_node_rmse: [0.0001, 0.0002], overall_rmse: 0.00015, converged: true },
};

const FITTED_SURFACE = {
  id: 'sabr_cube',
  payload_type: 'SwaptionVolSpec',
  base: { shape: 'SabrCalibrate' },
  axes_expiries: [{ n: 1, unit: 'Years' }],
  axes_tenors: [{ n: 2, unit: 'Years' }, { n: 5, unit: 'Years' }],
  axes_strikes: [-0.01, 0, 0.01],
  sabr_market_vols: [
    [
      [0.42, 0.35, 0.318],
      [0.40, { quoteId: 'Q1' }, NaN],
    ],
  ],
} as unknown as VolSurfaceSpec;

describe('buildFittedSmileNodes', () => {
  const resolve = (id?: string) => (id === 'Q1' ? 0.33 : null);

  it('produces one node per (expiry, tenor) with a dense Hagan-fitted curve', () => {
    const { nodes, missing } = buildFittedSmileNodes(FITTED_DIAG, FITTED_SURFACE, resolve);
    expect(missing).toBeNull();
    expect(nodes).toHaveLength(2);
    const n0 = nodes[0];
    expect(n0.expiryLabel).toBe('1Y');
    expect(n0.tenorLabel).toBe('2Y');
    expect(n0.spreadsBp).toHaveLength(41);
    expect(n0.spreadsBp[0]).toBeCloseTo(-120, 9);
    expect(n0.spreadsBp[40]).toBeCloseTo(120, 9);
    // The fitted curve IS Hagan on the calibrated node parameters.
    const mid = Math.floor(41 / 2);
    expect(n0.spreadsBp[mid]).toBeCloseTo(0, 9);
    expect(n0.fittedVols[mid]).toBeCloseTo(
      haganLognormalVol(0.03, 0.03, 1.0, 0.06, 0.5, -0.25, 0.45),
      12,
    );
    // Market dots: literal cells kept, quote cells resolved, NaN skipped.
    expect(n0.marketSpreadsBp).toEqual([-100, 0, 100]);
    expect(n0.marketVols).toEqual([0.42, 0.35, 0.318]);
    const n1 = nodes[1];
    expect(n1.marketSpreadsBp).toEqual([-100, 0]);
    expect(n1.marketVols).toEqual([0.40, 0.33]);
  });

  it('reports a missing reason when per-node forwards are absent (stale cache)', () => {
    const { nodes, missing } = buildFittedSmileNodes(
      { ...FITTED_DIAG, forward_per_node: undefined },
      FITTED_SURFACE,
      resolve,
    );
    expect(nodes).toEqual([]);
    expect(missing).toMatch(/forwards/);
  });

  it('reports a missing reason when the surface has no strike axis', () => {
    const { missing } = buildFittedSmileNodes(
      FITTED_DIAG,
      { ...FITTED_SURFACE, axes_strikes: [] },
      resolve,
    );
    expect(missing).toMatch(/strike axis/);
  });
});

describe('buildSabrParamsCsv / buildSabrFittedCsv', () => {
  it('emits one params row per node with the documented header', () => {
    const csv = buildSabrParamsCsv(FITTED_DIAG, ['1Y'], ['2Y', '5Y']);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('expiry,tenor,forward,atm_vol,time_to_expiry,alpha,beta,rho,nu,rmse');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe('1Y,2Y,0.03,0.3504,1,0.06,0.5,-0.25,0.45,0.0001');
    expect(lines[2]).toBe('1Y,5Y,0.032,0.34,1,0.062,0.5,-0.2,0.4,0.0002');
  });

  it('emits the long-format fitted CSV over the plot grid', () => {
    const { nodes } = buildFittedSmileNodes(FITTED_DIAG, FITTED_SURFACE, () => null);
    const csv = buildSabrFittedCsv(nodes);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('expiry,tenor,strike_spread_bp,fitted_vol');
    // 2 nodes x 41 finite points.
    expect(lines).toHaveLength(1 + 2 * 41);
    const first = lines[1].split(',');
    expect(first[0]).toBe('1Y');
    expect(first[1]).toBe('2Y');
    expect(Number(first[2])).toBeCloseTo(-120, 9);
    expect(Number(first[3])).toBeGreaterThan(0);
  });

  it('slugs surface names for filenames', () => {
    expect(csvNameSlug('EUR SABR cube')).toBe('EUR-SABR-cube');
    expect(csvNameSlug('  weird//name!! ')).toBe('weird-name');
    expect(csvNameSlug('')).toBe('surface');
  });
});

describe('strikeToBp / bpToStrike', () => {
  it('converts rate decimals to display basis points without float noise', () => {
    expect(strikeToBp(-0.02)).toBe(-200);
    expect(strikeToBp(0.005)).toBe(50);
    expect(strikeToBp(0)).toBe(0);
  });
  it('converts basis points back to rate decimals', () => {
    expect(bpToStrike(-200)).toBe(-0.02);
    expect(bpToStrike(100)).toBe(0.01);
  });
});

describe('seedSmileCubeSurface', () => {
  const base = {
    id: 'cube',
    payload_type: 'SwaptionVolSpec',
    base: { shape: 'SmileCube3D' },
    axes_expiries: [{ n: 1, unit: 'Years' }],
    axes_tenors: [{ n: 5, unit: 'Years' }, { n: 10, unit: 'Years' }],
  } as VolSurfaceSpec;

  it('moves a legacy ATM grid to the ATM column and leaves the wings empty', () => {
    const seeded = seedSmileCubeSurface({ ...base, grid: [[0.01, 0.011]] })!;
    expect(seeded.strike_kind).toBe('SpreadFromATM');
    expect(seeded.axes_strikes).toEqual(DEFAULT_SMILE_CUBE_SPREADS);
    expect(seeded.smile_cube_vols?.[0]?.[0]?.[2]).toBe(0.01);
    expect(seeded.smile_cube_vols?.[0]?.[1]?.[2]).toBe(0.011);
    expect(Number.isNaN(seeded.smile_cube_vols?.[0]?.[0]?.[0] as number)).toBe(true);
  });

  it('is a no-op once the surface has its cube', () => {
    const seeded = seedSmileCubeSurface(base)!;
    expect(seedSmileCubeSurface(seeded)).toBeNull();
  });
});

describe('remapCubeStrikes', () => {
  it('keeps cells with their strike value when the axis changes', () => {
    const out = remapCubeStrikes([[[1, 2, 3]]], [-0.01, 0, 0.01], [0, 0.005, 0.01], 1, 1);
    expect(out[0][0][0]).toBe(2);
    expect(Number.isNaN(out[0][0][1] as number)).toBe(true);
    expect(out[0][0][2]).toBe(3);
  });
});

describe('unsupportedSurfaceReason', () => {
  it('flags optionlet and non-constant equity surfaces only', () => {
    expect(unsupportedSurfaceReason({ id: 'o', payload_type: 'OptionletVolSpec', base: {} } as VolSurfaceSpec)).toMatch(/Optionlet/);
    expect(unsupportedSurfaceReason({ id: 'e', payload_type: 'BlackVolSpec', base: { shape: 'SurfaceFromPrices' } } as VolSurfaceSpec)).toMatch(/SurfaceFromPrices/);
    expect(unsupportedSurfaceReason({ id: 'c', payload_type: 'BlackVolSpec', base: { shape: 'Constant' } } as VolSurfaceSpec)).toBeNull();
    expect(unsupportedSurfaceReason({ id: 's', payload_type: 'SwaptionVolSpec', base: { shape: 'SmileCube3D' } } as VolSurfaceSpec)).toBeNull();
  });
});

describe('curve set for the swaption float index', () => {
  const swapPoint = (index: string) => ({ point_type: 'SwapHelper', point: { rate: 0.02, float_index: { id: index } } });
  const curve = (id: string, role: string, points: unknown[]) => ({ id, name: id, role, points }) as unknown as Curve;
  const set = (id: string, name: string, currency: string, curves: Curve[]) =>
    ({ id, name, currency, as_of_date: '2026-11-13', curve_refs: [], quote_ids: [], createdAt: '', updatedAt: '', curves }) as unknown as CurveSet;
  const resolve = (cs: CurveSet) => cs.curves ?? [];
  const usd = set('usd', 'USD set', 'USD', [curve('sofr', 'discount', [{ point_type: 'OISHelper', point: { overnight_index: { id: 'SOFR' } } }])]);
  const eurDiscountOnly = set('eur-d', 'EUR discount only', 'EUR', [curve('estr', 'discount', [{ point_type: 'OISHelper', point: { overnight_index: { id: 'ESTR' } } }])]);
  const eur = set('eur', 'EUR set', 'EUR', [curve('estr', 'discount', []), curve('e6m', 'forward', [swapPoint('EURIBOR_6M')])]);

  it('finds the curves built on an index', () => {
    expect(curvesForwardingIndex(resolve(eur), 'EURIBOR_6M').map(c => c.id)).toEqual(['e6m']);
    expect(curvesForwardingIndex(resolve(usd), 'EURIBOR_6M')).toEqual([]);
  });

  it('picks the set that forwards the float index, not the first set', () => {
    expect(pickCurveSetForIndex([usd, eurDiscountOnly, eur], 'EURIBOR_6M', 'EUR', resolve)?.id).toBe('eur');
    // No set forwards it: one in the swap index currency, then the first.
    expect(pickCurveSetForIndex([usd, eurDiscountOnly], 'EURIBOR_6M', 'EUR', resolve)?.id).toBe('eur-d');
    expect(pickCurveSetForIndex([usd], 'EURIBOR_6M', 'EUR', resolve)?.id).toBe('usd');
    expect(pickCurveSetForIndex([], 'EURIBOR_6M', 'EUR', resolve)).toBeUndefined();
  });

  it('says which curve is missing and where it is', () => {
    expect(missingForwardingCurveNote(eur, resolve(eur), 'EURIBOR_6M', 'EUR_SWAP_6M', [usd, eur], resolve)).toBeNull();
    const note = missingForwardingCurveNote(usd, resolve(usd), 'EURIBOR_6M', 'EUR_SWAP_6M', [usd, eur], resolve);
    expect(note).toContain('“USD set” has no curve that forwards EURIBOR_6M (the floating leg of EUR_SWAP_6M)');
    expect(note).toContain('Choose “EUR set”');
    const alone = missingForwardingCurveNote(usd, resolve(usd), 'EURIBOR_6M', 'EUR_SWAP_6M', [usd], resolve);
    expect(alone).toContain('Add a curve built on EURIBOR_6M to this set');
  });
});

describe('discounting and forwarding curve of a set', () => {
  const swapPoint = (index: string) => ({ point_type: 'SwapHelper', point: { rate: 0.02, float_index: { id: index } } });
  const oisPoint = (index: string) => ({ point_type: 'OISHelper', point: { overnight_index: { id: index } } });
  const curve = (id: string, role: string, points: unknown[]) => ({ id, name: `${id} name`, role, points }) as unknown as Curve;
  const set = (refs: Array<[string, string]>) =>
    ({ id: 's', name: 'S', currency: 'EUR', curve_refs: refs.map(([curve_id, role], i) => ({ id: `r${i}`, curve_id, role })) }) as unknown as CurveSet;
  const disc = curve('estr', 'discount', [oisPoint('ESTR')]);
  const fwd = curve('e6m', 'projection', [swapPoint('EURIBOR_6M')]);

  it('takes the curve built on the float index, whatever the order or the role word', () => {
    for (const curves of [[disc, fwd], [fwd, disc]]) {
      const cs = set([['estr', 'discount'], ['e6m', 'forward']]);
      expect(pickDiscountingCurve(cs, curves)).toBe('estr');
      expect(pickForwardingCurve(cs, curves, 'EURIBOR_6M', 'estr')).toEqual({ id: 'e6m', onIndex: true });
    }
  });

  it('never forwards on the discounting curve when another curve is built on the index', () => {
    // The discount curve is also quoted on the index (dual use): the non-discount one wins.
    const both = curve('estr', 'discount', [swapPoint('EURIBOR_6M')]);
    expect(pickForwardingCurve(set([['estr', 'discount'], ['e6m', 'forward']]), [both, fwd], 'EURIBOR_6M', 'estr').id).toBe('e6m');
    // Single-curve set built on the index: that curve forwards (it is on the index).
    expect(pickForwardingCurve(set([['estr', 'discount']]), [both], 'EURIBOR_6M', 'estr')).toEqual({ id: 'estr', onIndex: true });
  });

  it('without a curve on the index: a forward curve of the set, else another curve, else the discounting curve (not on the index)', () => {
    const other = curve('e3m', 'projection', [swapPoint('EURIBOR_3M')]);
    expect(pickForwardingCurve(set([['estr', 'discount'], ['e3m', 'forward']]), [disc, other], 'EURIBOR_6M', 'estr')).toEqual({ id: 'e3m', onIndex: false });
    expect(pickForwardingCurve(set([['estr', 'discount']]), [disc], 'EURIBOR_6M', 'estr')).toEqual({ id: 'estr', onIndex: false });
    expect(pickForwardingCurve(null, [], 'EURIBOR_6M', '')).toEqual({ id: '', onIndex: false });
  });

  it('discounting: the set marks it, else the curve role, else the first curve', () => {
    expect(pickDiscountingCurve(set([['e6m', 'forward'], ['estr', 'discount']]), [fwd, disc])).toBe('estr');
    expect(pickDiscountingCurve(set([]), [fwd, disc])).toBe('estr');
    expect(pickDiscountingCurve(set([]), [fwd])).toBe('e6m');
  });
});
