import { NEW_SURFACE_CONSTANT_VOL } from '../../../lib/volDefaults';
import type { DisplayUnits } from './types';
import type { MatrixCell } from '../../../lib/types/matrix2d';
import { collectIndexRefIds, type Curve, type CurveSet } from '../../../lib/types';
import type { SwaptionVolDiagnostics, VolSurfaceSampleResult } from '../../../lib/quantra-types';
import type { VolSurfaceSpec } from '../../../lib/storage/volSurfaces';
import type { StoredIndexSpec } from '../../../lib/storage/indices';
import { yearsToPeriod } from '../../../lib/storage/volSurfacePayload';
import { buildSpreadGridBp, haganSmileOverGrid, type FittedSmileNode } from '../../../lib/sabr';

/**
 * The subset of registered indices that can legitimately serve as a swap's
 * floating leg: IBOR-family and Overnight rate indices. Inflation indices
 * (e.g. EUHICP_YY) are explicitly excluded — the engine cannot resolve an
 * inflation index as a swap float leg ("Unknown index id: …") and silently
 * returns an EMPTY vol surface (HTTP 200, 0 cells). Returns the ids only.
 */
export function rateFloatIndexOptions(indices: StoredIndexSpec[]): string[] {
  return indices
    .filter(i => i.type === 'IBOR' || i.type === 'Overnight')
    .map(i => i.id);
}

/**
 * Derives the swap-index id for a registered rate index, mirroring the
 * QuantLib-style naming the workbench uses to populate the Swap Index
 * dropdown. IBOR indices map to `${CCY}_SWAP_${n}${code}` (e.g. EURIBOR_6M →
 * EUR_SWAP_6M); everything else (Overnight) maps to `${id}_OIS`. This is the
 * SINGLE source of the derivation — both `swapIndexOptions` and the
 * coherent float-leg auto-select reuse it so they can never drift apart.
 *
 * The currency is taken from `idx.currency` (e.g. EURIBOR_6M ⇒ "EUR") and
 * only falls back to the id prefix when absent. Using the id prefix alone is
 * wrong for family-named ids: `EURIBOR_6M`.split('_')[0] === "EURIBOR" would
 * yield `EURIBOR_SWAP_6M`, which does NOT match the seeded/default swap index
 * `EUR_SWAP_6M` — so the coherent auto-select would miss and fall back to the
 * wrong-tenor first IBOR (EURIBOR_1M → empty surface).
 */
export function swapIndexIdForIndex(idx: StoredIndexSpec): string {
  const ccy = (idx.currency || idx.id.split('_')[0] || 'USD').toUpperCase();
  if (idx.type === 'IBOR') {
    const n = idx.tenor_number ?? 6;
    const u = (idx.tenor_time_unit || 'Months').toString();
    const code = u.startsWith('Year') ? 'Y' : u.startsWith('Week') ? 'W' : u.startsWith('Day') ? 'D' : 'M';
    return `${ccy}_SWAP_${n}${code}`;
  }
  return `${idx.id}_OIS`;
}

/**
 * Picks the default float index for the swaption underlying's floating leg.
 *
 * The float leg MUST be COHERENT with the currently-selected swap index:
 * `EUR_SWAP_6M` needs `EURIBOR_6M`, not just any IBOR. Picking the wrong
 * tenor (e.g. the first IBOR `EURIBOR_1M`) yields an index with no forwarding
 * curve → engine "Unknown index id" → empty surface. So when `swapIndexId`
 * is given we first prefer the IBOR whose derived swap-index id matches it;
 * several matches (e.g. an example index and a copy of it): the oldest.
 *
 * With a swap index, only an index in the swap index's CURRENCY is ever
 * picked (an IBOR first, then an Overnight index); none: `undefined`, the
 * user chooses. Without a swap index: prefer any IBOR-family index, then the
 * first available rate option. `options` MUST already be the rate-only list
 * from `rateFloatIndexOptions` so the result is never an inflation index.
 */
export function pickDefaultFloatIndex(
  indices: StoredIndexSpec[],
  options: string[],
  swapIndexId?: string,
): string | undefined {
  const candidates = indices.filter(i => options.includes(i.id));
  if (swapIndexId) {
    const ccy = swapIndexCurrency(swapIndexId, indices);
    const sameCcy = ccy ? candidates.filter(i => indexCurrency(i) === ccy) : candidates;
    const coherent = sameCcy.filter(i => swapIndexIdForIndex(i) === swapIndexId);
    if (coherent.length > 0) return oldest(coherent).id;
    if (ccy) {
      return (sameCcy.find(i => i.type === 'IBOR') ?? sameCcy.find(i => i.type === 'Overnight'))?.id;
    }
  }
  const firstIbor = candidates.find(i => i.type === 'IBOR')?.id;
  return firstIbor ?? options[0];
}

/** The currency an index is in (its own field, else the id's prefix). */
export function indexCurrency(idx: StoredIndexSpec): string {
  return (idx.currency || idx.id.split('_')[0] || '').toUpperCase();
}

/** The currency of a swap index id: `EUR_SWAP_6M` → EUR; `ESTR_OIS` → ESTR's currency. */
export function swapIndexCurrency(swapIndexId: string, indices: StoredIndexSpec[]): string | undefined {
  const swap = /^([A-Za-z]{3})_SWAP_/.exec(swapIndexId);
  if (swap) return swap[1].toUpperCase();
  if (swapIndexId.endsWith('_OIS')) {
    const overnight = indices.find(i => i.id === swapIndexId.slice(0, -'_OIS'.length));
    return overnight ? indexCurrency(overnight) : undefined;
  }
  return undefined;
}

function oldest(list: StoredIndexSpec[]): StoredIndexSpec {
  return list.reduce((a, b) => ((b.createdAt || '') < (a.createdAt || '') ? b : a));
}

/**
 * Editable Swaption surface kinds — i.e. those that render a Matrix2DEditor
 * over `surface.grid` (or the four SABR-parameter grids, or the 3D SABR
 * market-vol cube). Constant has no matrix.
 */
export type EditableSwaptionKind = 'AtmMatrix' | 'SmileCube' | 'SabrParams' | 'SabrCalibrate';

/**
 * Returns a backfilled `VolSurfaceSpec` whose `axes_expiries` / `axes_tenors`
 * are seeded from the legacy `expiries` / `tenors: number[]` (years) when
 * either axis is empty, or `null` if no backfill is needed (the surface is
 * already on the period-axes schema).
 *
 * Why this exists: surfaces saved before the
 * `axes_expiries`/`axes_tenors` fields existed carry only the legacy fields.
 * Without backfill, the Matrix2DEditor mounted for AtmMatrix /
 * SmileCube renders its empty-state ("Add at least one row and one column…")
 * because it reads `axes_expiries.length === 0`, even though the saved
 * `grid` is fully populated.
 *
 * `yearsToPeriod` ensures fractional years like `1/12` become integer
 * Periods (`{n: 1, unit: 'Months'}`) per the `quantra_Period.n: int`
 * OpenAPI contract — same conversion `applyKindChangeToSurface` uses for
 * kind-transition seeding, so opening a legacy surface and changing its
 * kind produce identical axes.
 */
export function backfillSurfaceAxesFromLegacy(
  surface: VolSurfaceSpec,
  kind: EditableSwaptionKind,
): VolSurfaceSpec | null {
  void kind;
  const needsExpiries = (!surface.axes_expiries || surface.axes_expiries.length === 0)
    && Array.isArray(surface.expiries) && surface.expiries.length > 0;
  const needsTenors = (!surface.axes_tenors || surface.axes_tenors.length === 0)
    && Array.isArray(surface.tenors) && surface.tenors.length > 0;
  if (!needsExpiries && !needsTenors) return null;
  const next: VolSurfaceSpec = { ...surface };
  if (needsExpiries) next.axes_expiries = surface.expiries!.map(yearsToPeriod);
  if (needsTenors) next.axes_tenors = surface.tenors!.map(yearsToPeriod);
  return next;
}

export function expiryLabelToYears(expiryLabel: string | undefined, asOfDate: string): number {
  if (!expiryLabel) return 0;
  const raw = expiryLabel.trim();
  const upper = raw.toUpperCase();
  const periodMatch = upper.match(/^(\d+(?:\.\d+)?)([DWMY])$/);
  if (periodMatch) {
    const n = Number(periodMatch[1]);
    const u = periodMatch[2];
    if (!Number.isFinite(n)) return 0;
    if (u === 'D') return n / 365;
    if (u === 'W') return (n * 7) / 365;
    if (u === 'M') return n / 12;
    return n;
  }

  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const asOfMatch = asOfDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!isoMatch || !asOfMatch) return 0;

  const y = Number(isoMatch[1]);
  const m = Number(isoMatch[2]);
  const d = Number(isoMatch[3]);
  const ay = Number(asOfMatch[1]);
  const am = Number(asOfMatch[2]);
  const ad = Number(asOfMatch[3]);
  if (![y, m, d, ay, am, ad].every(Number.isFinite)) return 0;

  const expiryTs = Date.UTC(y, m - 1, d);
  const asOfTs = Date.UTC(ay, am - 1, ad);
  return (expiryTs - asOfTs) / (365 * 24 * 60 * 60 * 1000);
}

export function isStrictlyIncreasing(values: number[]): boolean {
  for (let i = 1; i < values.length; i += 1) {
    if (!(values[i] > values[i - 1])) return false;
  }
  return true;
}

function toDisplayVol(v: number, units: DisplayUnits): number {
  if (units === 'bps') return v * 10000;
  if (units === 'pct') return v * 100;
  return v;
}

export type CubeGeometry = {
  ok: boolean;
  error?: string;
  x: number[];
  y: number[];
  z: number[][];
  nE: number;
  nT: number;
  nS: number;
  k: number;
  expiryLabels: string[];
  tenorLabels: string[];
  zMin: number;
  zMax: number;
  xStrictlyIncreasing: boolean;
  yStrictlyIncreasing: boolean;
  yAllZero: boolean;
  yHasDuplicates: boolean;
};

export type EquityGeometry = {
  ok: boolean;
  error?: string;
  x: number[];
  y: number[];
  z: number[][];
  nE: number;
  nS: number;
  expiryLabels: string[];
  strikeLabels: string[];
  zMin: number;
  zMax: number;
  xStrictlyIncreasing: boolean;
  yStrictlyIncreasing: boolean;
  yAllZero: boolean;
  yHasDuplicates: boolean;
};

export function buildCubeGeometry(
  sample: VolSurfaceSampleResult,
  selectedStrikeIdx: number,
  displayUnits: DisplayUnits,
  asOfDate: string
): CubeGeometry {
  const nE = sample.n_expiries || sample.expiries?.length || 0;
  const nT = sample.n_tenors || sample.tenors?.length || 0;
  const nS = sample.n_strikes || sample.strikes?.length || 0;
  const vols = sample.vols || [];
  const expiryLabels = sample.expiries || [];
  const tenorLabels = (sample.tenors || []).map(t => `${t.n}${t.unit?.[0] || ''}`);

  if (!nE || !nT || !nS || vols.length === 0) {
    return {
      ok: false,
      error: 'No cube values',
      x: [],
      y: [],
      z: [],
      nE, nT, nS, k: 0,
      expiryLabels,
      tenorLabels,
      zMin: 0,
      zMax: 0,
      xStrictlyIncreasing: false,
      yStrictlyIncreasing: false,
      yAllZero: true,
      yHasDuplicates: false,
    };
  }
  if ((nE * nT * nS) !== vols.length) {
    return {
      ok: false,
      error: 'Shape mismatch: n_expiries*n_tenors*n_strikes does not match vols length.',
      x: [],
      y: [],
      z: [],
      nE, nT, nS, k: 0,
      expiryLabels,
      tenorLabels,
      zMin: 0,
      zMax: 0,
      xStrictlyIncreasing: false,
      yStrictlyIncreasing: false,
      yAllZero: true,
      yHasDuplicates: false,
    };
  }
  if (!sample.tenors?.length || !sample.expiries?.length) {
    return {
      ok: false,
      error: 'No data: missing expiries or tenors in sample response.',
      x: [],
      y: [],
      z: [],
      nE, nT, nS, k: 0,
      expiryLabels,
      tenorLabels,
      zMin: 0,
      zMax: 0,
      xStrictlyIncreasing: false,
      yStrictlyIncreasing: false,
      yAllZero: true,
      yHasDuplicates: false,
    };
  }

  const x = (sample.tenors || []).map(t => {
    if (t.unit === 'Days') return t.n / 365;
    if (t.unit === 'Weeks') return (t.n * 7) / 365;
    if (t.unit === 'Months') return t.n / 12;
    return t.n;
  });
  const y = (sample.expiries || []).map(v => expiryLabelToYears(v, asOfDate));
  const k = Math.max(0, Math.min(selectedStrikeIdx, nS - 1));
  const z: number[][] = Array.from({ length: nE }, () => Array.from({ length: nT }, () => NaN));
  let zMin = Number.POSITIVE_INFINITY;
  let zMax = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < nE; i += 1) {
    for (let j = 0; j < nT; j += 1) {
      const value = toDisplayVol(vols[(i * nT + j) * nS + k] ?? NaN, displayUnits);
      z[i][j] = value;
      if (Number.isFinite(value)) {
        if (value < zMin) zMin = value;
        if (value > zMax) zMax = value;
      }
    }
  }
  if (!Number.isFinite(zMin) || !Number.isFinite(zMax)) {
    zMin = 0;
    zMax = 0;
  }
  const ySet = new Set(y.map(v => v.toFixed(12)));
  return {
    ok: true,
    x,
    y,
    z,
    nE,
    nT,
    nS,
    k,
    expiryLabels,
    tenorLabels,
    zMin,
    zMax,
    xStrictlyIncreasing: isStrictlyIncreasing(x),
    yStrictlyIncreasing: isStrictlyIncreasing(y),
    yAllZero: y.every(v => Math.abs(v) < 1e-12),
    yHasDuplicates: ySet.size !== y.length,
  };
}

export function buildEquityGeometry(
  sample: VolSurfaceSampleResult,
  displayUnits: DisplayUnits,
  asOfDate: string,
  strikeFallback: number[] = []
): EquityGeometry {
  const nE = sample.n_expiries || sample.expiries?.length || 0;
  const vols = sample.vols || [];
  const expiryLabels = sample.expiries || [];
  const inferredNS = nE > 0 && vols.length >= nE ? Math.floor(vols.length / nE) : 0;
  const declaredNS = sample.n_strikes || sample.strikes?.length || 0;
  const nS = declaredNS > 1
    ? declaredNS
    : (strikeFallback.length > 1
      ? strikeFallback.length
      : (inferredNS > 1 ? inferredNS : Math.max(declaredNS, inferredNS)));
  const x = sample.strikes?.length === nS
    ? sample.strikes
    : (strikeFallback.length === nS
      ? strikeFallback
      : Array.from({ length: Math.max(nS, 0) }, (_, i) => i + 1));
  const strikeLabels = x.map(v => Number(v).toFixed(4));

  if (!nE || !nS || vols.length === 0) {
    return {
      ok: false,
      error: 'No equity surface values',
      x: [],
      y: [],
      z: [],
      nE,
      nS,
      expiryLabels,
      strikeLabels,
      zMin: 0,
      zMax: 0,
      xStrictlyIncreasing: false,
      yStrictlyIncreasing: false,
      yAllZero: true,
      yHasDuplicates: false,
    };
  }

  if (nS <= 0 || (nE * nS) !== vols.length) {
    return {
      ok: false,
      error: 'Shape mismatch: n_expiries*n_strikes does not match vols length.',
      x: [],
      y: [],
      z: [],
      nE,
      nS,
      expiryLabels,
      strikeLabels,
      zMin: 0,
      zMax: 0,
      xStrictlyIncreasing: false,
      yStrictlyIncreasing: false,
      yAllZero: true,
      yHasDuplicates: false,
    };
  }

  const y = (sample.expiries || []).map(v => expiryLabelToYears(v, asOfDate));
  const z: number[][] = Array.from({ length: nE }, () => Array.from({ length: nS }, () => NaN));
  let zMin = Number.POSITIVE_INFINITY;
  let zMax = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < nE; i += 1) {
    for (let k = 0; k < nS; k += 1) {
      const value = toDisplayVol(vols[i * nS + k] ?? NaN, displayUnits);
      z[i][k] = value;
      if (Number.isFinite(value)) {
        if (value < zMin) zMin = value;
        if (value > zMax) zMax = value;
      }
    }
  }

  if (!Number.isFinite(zMin) || !Number.isFinite(zMax)) {
    zMin = 0;
    zMax = 0;
  }
  const ySet = new Set(y.map(v => v.toFixed(12)));

  return {
    ok: true,
    x,
    y,
    z,
    nE,
    nS,
    expiryLabels,
    strikeLabels,
    zMin,
    zMax,
    xStrictlyIncreasing: isStrictlyIncreasing(x),
    yStrictlyIncreasing: isStrictlyIncreasing(y),
    yAllZero: y.every(v => Math.abs(v) < 1e-12),
    yHasDuplicates: ySet.size !== y.length,
  };
}

// ---------------------------------------------------------------------------
// SABR-calibrate cube <-> flat nodes-by-strikes matrix projection
// ---------------------------------------------------------------------------

/** True when the cell is either a finite/NaN number literal or a quote ref.
 * `null` (a NaN literal that went through a JSON round trip) is NOT valid and
 * is coerced to a NaN literal so the Matrix2DEditor renders an empty input. */
function coerceCubeCell(cell: unknown): MatrixCell {
  if (typeof cell === 'number') return cell;
  if (cell && typeof cell === 'object' && 'quoteId' in (cell as Record<string, unknown>)) {
    return cell as MatrixCell;
  }
  return NaN as MatrixCell;
}

/**
 * Project the 3D market-vol cube `[expiry][tenor][strike]` onto a flat 2D
 * matrix whose rows are the (expiry, tenor) nodes in row-major order
 * (row = e * nTenors + t) and whose columns are the strikes. This is the
 * layout the SabrCalibrate vols editor renders: one row per calibration
 * node, one column per strike spread, so a whole broker-style smile table
 * pastes in one go.
 */
export function cubeToNodesMatrix(
  cube: ReadonlyArray<ReadonlyArray<ReadonlyArray<unknown>>> | undefined,
  nE: number,
  nT: number,
  nS: number,
): MatrixCell[][] {
  const out: MatrixCell[][] = [];
  for (let i = 0; i < nE; i += 1) {
    for (let j = 0; j < nT; j += 1) {
      const row: MatrixCell[] = [];
      for (let k = 0; k < nS; k += 1) {
        row.push(coerceCubeCell(cube?.[i]?.[j]?.[k]));
      }
      out.push(row);
    }
  }
  return out;
}

/**
 * Inverse of `cubeToNodesMatrix`: rebuild the 3D cube from the flat
 * nodes-by-strikes matrix. Missing cells become NaN literals.
 */
export function nodesMatrixToCube(
  matrix: ReadonlyArray<ReadonlyArray<MatrixCell>> | undefined,
  nE: number,
  nT: number,
  nS: number,
): MatrixCell[][][] {
  const cube: MatrixCell[][][] = [];
  for (let i = 0; i < nE; i += 1) {
    const eRow: MatrixCell[][] = [];
    for (let j = 0; j < nT; j += 1) {
      const tRow: MatrixCell[] = [];
      const flatRow = matrix?.[i * nT + j];
      for (let k = 0; k < nS; k += 1) {
        tRow.push(coerceCubeCell(flatRow?.[k]));
      }
      eRow.push(tRow);
    }
    cube.push(eRow);
  }
  return cube;
}

/** Rate-decimal strike spread -> display basis points (e.g. -0.01 -> -100). */
export function strikeToBp(s: number): number {
  return Number((s * 10000).toFixed(4));
}

/** Display basis points -> rate-decimal strike spread (e.g. -100 -> -0.01). */
export function bpToStrike(bp: number): number {
  return bp / 10000;
}

/**
 * FlatBuffers TimeUnit enum (engine schema, alphabetical ordering). The
 * /v1/calibrate-swaption-vol diagnostics echo the calibration grid's periods
 * with the NUMERIC enum unit (e.g. {n: 1, unit: 8} for 1 Year), while the
 * portal's own Period type carries the string unit. Decode numbers to the
 * matching string; strings pass through unchanged.
 */
const FB_TIME_UNITS: Record<number, string> = {
  0: 'Days',
  1: 'Hours',
  2: 'Microseconds',
  3: 'Milliseconds',
  4: 'Minutes',
  5: 'Months',
  6: 'Seconds',
  7: 'Weeks',
  8: 'Years',
};

export function decodeDiagnosticsPeriod(p: { n: number; unit: number | string }): { n: number; unit: string } {
  const unit = typeof p.unit === 'number' ? (FB_TIME_UNITS[p.unit] ?? 'Days') : p.unit;
  return { n: p.n, unit };
}

// ---------------------------------------------------------------------------
// Draft-first surface creation
// ---------------------------------------------------------------------------

/**
 * Placeholder id carried by an UNSAVED draft surface. The draft lives only in
 * component state; this id never reaches the database (the first explicit
 * Save swaps it for the user-entered name). It IS what goes on the sampling
 * wire while editing a draft, where it is only a label.
 */
export const DRAFT_SURFACE_ID = 'draft';

function periodShortLabel(p: { n: number; unit: string }): string {
  const unit = p.unit === 'Months' ? 'M' : p.unit === 'Years' ? 'Y' : p.unit === 'Weeks' ? 'W' : 'D';
  return `${p.n}${unit}`;
}

/**
 * Build a fresh LOCAL DRAFT surface spec. Mirrors the defaults the old
 * create-and-persist flow used, but with the draft placeholder id; nothing is
 * persisted until the user's first explicit Save (which requires a name).
 */
export function createDraftSurfaceSpec(
  targetType: 'Swaption' | 'EquityBlack',
  asOfDate: string,
): VolSurfaceSpec {
  const now = new Date().toISOString();
  return {
    id: DRAFT_SURFACE_ID,
    payload_type: targetType === 'EquityBlack' ? 'BlackVolSpec' : 'SwaptionVolSpec',
    base: {
      reference_date: asOfDate,
      calendar: targetType === 'EquityBlack' ? 'NullCalendar' : 'TARGET',
      business_day_convention: 'ModifiedFollowing',
      day_counter: 'Actual365Fixed',
      ...(targetType === 'EquityBlack' ? {} : { volatility_type: 'Normal' as const }),
      shape: 'Constant',
      constant_vol: NEW_SURFACE_CONSTANT_VOL[targetType === 'EquityBlack' ? 'EquityBlack' : 'Swaption'],
    },
    expiries: [],
    tenors: [],
    strikes: targetType === 'EquityBlack' ? [80, 100, 120] : [],
    grid: [],
    createdAt: now,
    updatedAt: now,
  } as VolSurfaceSpec;
}

/**
 * Validate a first-save surface name. Returns a human-readable error message,
 * or null when the name is usable. The name doubles as the backend row name
 * and the entity id other stores reference, so it must be non-empty and
 * unique among the caller's surfaces.
 */
export function validateNewSurfaceName(name: string, existingIds: string[]): string | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'Enter a surface name before saving.';
  if (trimmed === DRAFT_SURFACE_ID) return `"${DRAFT_SURFACE_ID}" is reserved; pick another name.`;
  if (existingIds.includes(trimmed)) return `A surface named "${trimmed}" already exists.`;
  return null;
}

// ---------------------------------------------------------------------------
// SABR fitted-smile assembly + CSV export
// ---------------------------------------------------------------------------

/**
 * Assemble the per-node fitted-smile data from a calibration diagnostics
 * block + the surface's market-vol cube. The fitted curve is filled with the
 * client-side Hagan evaluation of the calibrated per-node parameters; the
 * caller may overwrite `fittedVols` per node with engine-sampled values when
 * the sample endpoint serves them (see the SabrCalibrate editor block).
 *
 * Returns `{ nodes: [], missing }` with a reason when the diagnostics lack
 * the per-node forwards / times / parameters the smiles need.
 */
export function buildFittedSmileNodes(
  diagnostics: SwaptionVolDiagnostics,
  surface: VolSurfaceSpec,
  resolveQuoteValueById: (id?: string) => number | null,
  gridPoints: number = 41,
): { nodes: FittedSmileNode[]; missing: string | null } {
  const expiries = (diagnostics.expiries && diagnostics.expiries.length > 0
    ? diagnostics.expiries.map(decodeDiagnosticsPeriod)
    : (surface.axes_expiries || []));
  const tenors = (diagnostics.tenors && diagnostics.tenors.length > 0
    ? diagnostics.tenors.map(decodeDiagnosticsPeriod)
    : (surface.axes_tenors || []));
  const nE = diagnostics.n_expiries ?? expiries.length;
  const nT = diagnostics.n_tenors ?? tenors.length;
  if (!nE || !nT) return { nodes: [], missing: 'Calibration grid dimensions unavailable.' };
  const nNodes = nE * nT;
  const need = (arr: number[] | undefined, label: string): string | null =>
    (!arr || arr.length < nNodes) ? `Diagnostics lack ${label}; recalibrate to render fitted smiles.` : null;
  const missing = need(diagnostics.forward_per_node, 'per-node forwards')
    || need(diagnostics.time_to_expiry_per_node, 'per-node times to expiry')
    || need(diagnostics.alpha_per_node, 'alpha per node')
    || need(diagnostics.beta_per_node, 'beta per node')
    || need(diagnostics.rho_per_node, 'rho per node')
    || need(diagnostics.nu_per_node, 'nu per node');
  if (missing) return { nodes: [], missing };

  const strikeSpreads = surface.axes_strikes || [];
  const spreadsBp = buildSpreadGridBp(strikeSpreads, gridPoints);
  if (spreadsBp.length === 0) {
    return { nodes: [], missing: 'Surface has no strike axis; add strike spreads to render fitted smiles.' };
  }
  const cube = (surface.sabr_market_vols || []) as MatrixCell[][][];
  const nodes: FittedSmileNode[] = [];
  for (let i = 0; i < nE; i += 1) {
    for (let j = 0; j < nT; j += 1) {
      const n = i * nT + j;
      const params = {
        forward: diagnostics.forward_per_node![n],
        timeToExpiry: diagnostics.time_to_expiry_per_node![n],
        alpha: diagnostics.alpha_per_node![n],
        beta: diagnostics.beta_per_node![n],
        rho: diagnostics.rho_per_node![n],
        nu: diagnostics.nu_per_node![n],
      };
      const marketSpreadsBp: number[] = [];
      const marketVols: number[] = [];
      for (let k = 0; k < strikeSpreads.length; k += 1) {
        const cell = cube?.[i]?.[j]?.[k];
        let value: number | null = null;
        if (typeof cell === 'number' && Number.isFinite(cell)) value = cell;
        else if (cell && typeof cell === 'object' && 'quoteId' in cell) {
          value = resolveQuoteValueById(cell.quoteId);
        }
        if (value !== null && Number.isFinite(value)) {
          marketSpreadsBp.push(strikeSpreads[k] * 10000);
          marketVols.push(value);
        }
      }
      nodes.push({
        nodeIndex: n,
        expiryLabel: expiries[i] ? periodShortLabel(expiries[i]) : String(i),
        tenorLabel: tenors[j] ? periodShortLabel(tenors[j]) : String(j),
        forward: params.forward,
        timeToExpiry: params.timeToExpiry,
        params,
        spreadsBp,
        fittedVols: haganSmileOverGrid(params, spreadsBp),
        marketSpreadsBp,
        marketVols,
      });
    }
  }
  return { nodes, missing: null };
}

/**
 * Per-node calibrated-parameters CSV: one row per (expiry, tenor) node.
 * Header matches the on-screen results table plus time_to_expiry.
 */
export function buildSabrParamsCsv(
  diagnostics: SwaptionVolDiagnostics,
  expiryLabels: string[],
  tenorLabels: string[],
): string {
  const nE = diagnostics.n_expiries ?? expiryLabels.length;
  const nT = diagnostics.n_tenors ?? tenorLabels.length;
  const at = (arr: number[] | undefined, idx: number): string => {
    const v = arr?.[idx];
    return typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
  };
  const rows = ['expiry,tenor,forward,atm_vol,time_to_expiry,alpha,beta,rho,nu,rmse'];
  for (let i = 0; i < nE; i += 1) {
    for (let j = 0; j < nT; j += 1) {
      const n = i * nT + j;
      rows.push([
        expiryLabels[i] ?? String(i),
        tenorLabels[j] ?? String(j),
        at(diagnostics.forward_per_node, n),
        at(diagnostics.atm_vol_per_node, n),
        at(diagnostics.time_to_expiry_per_node, n),
        at(diagnostics.alpha_per_node, n),
        at(diagnostics.beta_per_node, n),
        at(diagnostics.rho_per_node, n),
        at(diagnostics.nu_per_node, n),
        at(diagnostics.calibration?.per_node_rmse, n),
      ].join(','));
    }
  }
  return rows.join('\n');
}

/**
 * Fitted-surface CSV in long format: one row per (expiry, tenor,
 * strike_spread_bp) over the SAME dense grid the fitted-smile plot renders.
 * Non-finite fitted vols (strike clamped non-positive) are skipped.
 */
export function buildSabrFittedCsv(nodes: FittedSmileNode[]): string {
  const rows = ['expiry,tenor,strike_spread_bp,fitted_vol'];
  for (const node of nodes) {
    for (let k = 0; k < node.spreadsBp.length; k += 1) {
      const v = node.fittedVols[k];
      if (!Number.isFinite(v)) continue;
      rows.push(`${node.expiryLabel},${node.tenorLabel},${node.spreadsBp[k]},${v}`);
    }
  }
  return rows.join('\n');
}

/** Filesystem-safe surface-name slug for CSV filenames. */
export function csvNameSlug(surfaceId: string): string {
  const slug = surfaceId.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'surface';
}

/**
 * Why the vol tools cannot sample / calibrate `surface`, or null when they
 * can. Mirrors the orchestrator's `vol_tool_surface_unsupported` 422:
 * OptionletVolSpec surfaces and equity BlackVolSpec surfaces other than
 * Constant (SurfaceFromPrices, grids) are not translated.
 */
export function unsupportedSurfaceReason(surface: VolSurfaceSpec): string | null {
  if (surface.payload_type === 'OptionletVolSpec') {
    return 'Optionlet (cap/floor) vol surfaces are not supported by the vol tools: they sample swaption surfaces and constant equity Black surfaces only.';
  }
  if (surface.payload_type === 'BlackVolSpec') {
    const shape = surface.base?.shape || 'Constant';
    if (shape !== 'Constant') {
      return `Equity ${shape} surfaces are not supported by the vol tools (only a constant Black vol is). Equity surfaces built from option quotes come with the equity vol workbench; switch the shape to Constant to sample this one.`;
    }
  }
  return null;
}

/** Default smile strikes: spreads from the ATM forward, -100bp..+100bp. */
export const DEFAULT_SMILE_CUBE_SPREADS: number[] = [-0.01, -0.005, 0, 0.005, 0.01];

/**
 * Prepare a SmileCube3D surface for the real cube editor: default strike
 * axis (spreads from ATM) and an (axes_expiries x axes_tenors x strikes)
 * `smile_cube_vols` cube. Surfaces saved before the cube editor carried only
 * an ATM grid (`grid`, which used to be sent as an ATM matrix): its values
 * move to the ATM column (spread 0) and every other cell starts empty, so
 * nothing is invented; the user fills the wings. Returns null when the
 * surface already has its cube.
 */
export function seedSmileCubeSurface(surface: VolSurfaceSpec): VolSurfaceSpec | null {
  if (surface.smile_cube_vols && surface.smile_cube_vols.length > 0 && (surface.axes_strikes?.length || 0) > 0) {
    return null;
  }
  const strikeKind = surface.strike_kind === 'Absolute' ? 'Absolute' : 'SpreadFromATM';
  const strikes = surface.axes_strikes && surface.axes_strikes.length > 0
    ? surface.axes_strikes
    : DEFAULT_SMILE_CUBE_SPREADS.slice();
  const nE = surface.axes_expiries?.length || 0;
  const nT = surface.axes_tenors?.length || 0;
  const atmIdx = strikeKind === 'SpreadFromATM' ? strikes.findIndex((k) => Math.abs(k) < 1e-12) : -1;
  const existing = surface.smile_cube_vols;
  const cube: MatrixCell[][][] = [];
  for (let i = 0; i < nE; i += 1) {
    const eRow: MatrixCell[][] = [];
    for (let j = 0; j < nT; j += 1) {
      const tRow: MatrixCell[] = [];
      for (let k = 0; k < strikes.length; k += 1) {
        const prior = existing?.[i]?.[j]?.[k];
        if (prior !== undefined && prior !== null) {
          tRow.push(prior as MatrixCell);
        } else if (k === atmIdx && surface.grid?.[i]?.[j] !== undefined && surface.grid?.[i]?.[j] !== null) {
          tRow.push(surface.grid[i][j]);
        } else {
          tRow.push(NaN as MatrixCell);
        }
      }
      eRow.push(tRow);
    }
    cube.push(eRow);
  }
  return { ...surface, strike_kind: strikeKind, axes_strikes: strikes, smile_cube_vols: cube };
}

/**
 * Re-index a [expiry][tenor][strike] cube after the strike axis changed:
 * cells follow their strike value; new strikes start empty (NaN).
 */
export function remapCubeStrikes(
  cube: ReadonlyArray<ReadonlyArray<ReadonlyArray<MatrixCell>>> | undefined,
  oldStrikes: number[],
  newStrikes: number[],
  nE: number,
  nT: number,
): MatrixCell[][][] {
  const lookup = newStrikes.map((s) => oldStrikes.findIndex((o) => Math.abs(o - s) < 1e-12));
  const out: MatrixCell[][][] = [];
  for (let i = 0; i < nE; i += 1) {
    const eRow: MatrixCell[][] = [];
    for (let j = 0; j < nT; j += 1) {
      eRow.push(lookup.map((oldK) => (oldK >= 0 ? (cube?.[i]?.[j]?.[oldK] ?? (NaN as MatrixCell)) : (NaN as MatrixCell))));
    }
    out.push(eRow);
  }
  return out;
}

/**
 * Curves that forward `indexId`: their helpers are quoted on that index
 * (a swap helper's float index, an OIS helper's overnight index).
 */
export function curvesForwardingIndex(curves: Curve[], indexId: string): Curve[] {
  if (!indexId) return [];
  return curves.filter(c => collectIndexRefIds(c.points || []).includes(indexId));
}

/**
 * The curve set the swaption sampler starts on: the first set with a curve
 * that forwards the float index, else the first set in the index's currency,
 * else the first set. (Taking the first set blindly sampled a EUR swap index
 * on a USD-only set.)
 */
export function pickCurveSetForIndex(
  curveSets: CurveSet[],
  floatIndexId: string,
  currency: string | undefined,
  resolveCurves: (cs: CurveSet) => Curve[],
): CurveSet | undefined {
  if (curveSets.length === 0) return undefined;
  const forwarding = curveSets.find(cs => curvesForwardingIndex(resolveCurves(cs), floatIndexId).length > 0);
  if (forwarding) return forwarding;
  const ccy = (currency || '').toUpperCase();
  const sameCcy = ccy ? curveSets.find(cs => (cs.currency || '').toUpperCase() === ccy) : undefined;
  return sameCcy ?? curveSets[0];
}

/** A curve's role in the set (the set's ref role first, then the curve's own). */
function roleInSet(curveSet: CurveSet | null, curve: Curve): string {
  const ref = (curveSet?.curve_refs || []).find(r => r.curve_id === curve.id);
  return String(ref?.role ?? curve.role ?? '');
}

const FORWARD_ROLES = new Set(['forward', 'forwarding', 'projection']);

/**
 * The discounting curve of a set: the curve the set marks as discount, else a
 * curve whose own role is discount, else the first curve ('' when none).
 */
export function pickDiscountingCurve(curveSet: CurveSet | null, curves: Curve[]): string {
  if (!curveSet || curves.length === 0) return '';
  const byRef = curves.find(c => roleInSet(curveSet, c) === 'discount');
  if (byRef) return byRef.id;
  const byOwn = curves.find(c => c.role === 'discount');
  return (byOwn ?? curves[0]).id;
}

export interface ForwardingCurvePick {
  /** Curve id ('' when the set has no curve). */
  id: string;
  /** True when the curve is built on the float index. */
  onIndex: boolean;
}

/**
 * The forwarding curve of a set for a float index, chosen by content (never
 * by list order across sets): a curve built on the float index (one the set
 * does not mark as discount first); without one, a curve the set marks as
 * forward, else any curve other than the discounting one, else the
 * discounting curve. `onIndex` says whether the pick is built on the index.
 */
export function pickForwardingCurve(
  curveSet: CurveSet | null,
  curves: Curve[],
  floatIndexId: string,
  discountingCurveId: string,
): ForwardingCurvePick {
  if (!curveSet || curves.length === 0) return { id: '', onIndex: false };
  const onIndex = curvesForwardingIndex(curves, floatIndexId);
  if (onIndex.length > 0) {
    const best = onIndex.find(c => roleInSet(curveSet, c) !== 'discount' && c.id !== discountingCurveId) ?? onIndex[0];
    return { id: best.id, onIndex: true };
  }
  const forward = curves.find(c => FORWARD_ROLES.has(roleInSet(curveSet, c)) && c.id !== discountingCurveId);
  const other = curves.find(c => c.id !== discountingCurveId && roleInSet(curveSet, c) !== 'discount');
  return { id: (forward ?? other)?.id ?? discountingCurveId, onIndex: false };
}

/**
 * Plain words when the selected curve set has no curve forwarding the float
 * index (null when it has one): which curve is missing and which set has it.
 */
export function missingForwardingCurveNote(
  curveSet: CurveSet | null,
  curves: Curve[],
  floatIndexId: string,
  swapIndexId: string,
  otherSets: CurveSet[],
  resolveCurves: (cs: CurveSet) => Curve[],
): string | null {
  if (!curveSet || !floatIndexId) return null;
  if (curvesForwardingIndex(curves, floatIndexId).length > 0) return null;
  const setName = curveSet.name || curveSet.id;
  const alternative = otherSets.find(cs => cs.id !== curveSet.id && curvesForwardingIndex(resolveCurves(cs), floatIndexId).length > 0);
  const swap = swapIndexId ? ` (the floating leg of ${swapIndexId})` : '';
  const fix = alternative
    ? `Choose “${alternative.name || alternative.id}”, which has one, or add a ${floatIndexId} curve to this set.`
    : `Add a curve built on ${floatIndexId} to this set (or choose a set that has one).`;
  return `Curve set “${setName}” has no curve that forwards ${floatIndexId}${swap}, so forward rates and ATM levels cannot come from the right curve. ${fix}`;
}
