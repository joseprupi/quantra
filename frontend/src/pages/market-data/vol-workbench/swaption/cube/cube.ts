/**
 * Swaption quote cubes: the input of the swaption pipeline (step 1).
 *
 * A cube is expiries × tenors × strikes (spreads from the ATM forward in
 * rate units, 0 = ATM; an ATM-only cube has the one strike 0) with a decimal
 * vol per node, `null` where there is no quote. It is saved as an option
 * sheet of kind `swaption_cube` (`POST /v1/option-sheets` with `cube`), typed
 * or pasted here, or read from a saved surface's grid. Pure functions only:
 * every number is the user's or the saved surface's.
 */
import type { MatrixCell } from '../../../../../lib/types/matrix2d';
import type { VolSurfaceSpec, VolatilityType } from '../../../../../lib/storage/volSurfaces';
import type { Period } from '../../types';

export type CubeVolatilityType = VolatilityType;

export interface SwaptionCube {
  as_of_date: string;
  swap_index_id: string;
  volatility_type: CubeVolatilityType;
  displacement?: number | null;
  strike_kind: 'SpreadFromATM' | 'Absolute';
  expiries: Period[];
  tenors: Period[];
  /** Strike axis in rate units (spreads: -0.005 = ATM − 50 bp). */
  strikes: number[];
  /** Decimal vols [expiry][tenor][strike]; null = no quote. */
  vols: Array<Array<Array<number | null>>>;
  note?: string | null;
}

/** How vols are typed and shown: basis points (normal vols), percent (lognormal) or decimal. */
export type VolUnit = 'bp' | 'pct' | 'decimal';

export const VOL_UNIT_SCALE: Record<VolUnit, number> = { bp: 1e4, pct: 100, decimal: 1 };
export const VOL_UNIT_LABEL: Record<VolUnit, string> = { bp: 'bp', pct: '%', decimal: 'decimal' };

/** The usual unit of a vol type: normal vols in bp, (shifted) lognormal in percent. */
export const defaultVolUnit = (t: CubeVolatilityType): VolUnit => (t === 'Normal' ? 'bp' : 'pct');

const UNIT_LETTER: Record<string, Period['unit']> = { D: 'Days', W: 'Weeks', M: 'Months', Y: 'Years' };
const LETTER_OF: Partial<Record<Period['unit'], string>> = { Days: 'D', Weeks: 'W', Months: 'M', Years: 'Y' };

/** "1Y", "6m", "10 Y", "2W" → a period; null when not a period. */
export function parsePeriod(s: string): Period | null {
  const m = /^\s*(\d+)\s*([dwmyDWMY])\s*$/.exec(s);
  if (!m) return null;
  return { n: Number(m[1]), unit: UNIT_LETTER[m[2].toUpperCase()] };
}

export const periodText = (p: Period) => `${p.n}${LETTER_OF[p.unit] ?? ` ${p.unit}`}`;

/** Years of a period (display order and charts only). */
export function periodYears(p: Period): number {
  switch (p.unit) {
    case 'Days': return p.n / 365;
    case 'Weeks': return (p.n * 7) / 365;
    case 'Months': return p.n / 12;
    case 'Years': return p.n;
    default: return p.n;
  }
}

const samePeriod = (a: Period, b: Period) => a.n === b.n && a.unit === b.unit;

/** A strike label: "ATM", "+50 bp", "-25 bp" (spreads) or the absolute rate in percent. */
export function strikeText(k: number, kind: SwaptionCube['strike_kind']): string {
  if (kind === 'Absolute') return `${(k * 100).toFixed(3)}%`;
  const bp = Math.round(k * 1e4 * 100) / 100;
  if (bp === 0) return 'ATM';
  return `${bp > 0 ? '+' : ''}${bp} bp`;
}

/** "ATM", "+50", "-25bp", "0" → spread in rate units (bp / 1e4). */
export function parseSpread(s: string): number | null {
  const t = s.trim().replace(/bps?$/i, '').trim();
  if (/^atm$/i.test(t)) return 0;
  if (t === '') return null;
  const v = Number(t.replace(/^\+/, ''));
  return Number.isFinite(v) ? v / 1e4 : null;
}

/** A vol typed in `unit` → decimal; null when blank, not a number or not positive. */
export function parseVol(s: string, unit: VolUnit): number | null {
  const t = s.trim();
  if (t === '' || t === '-' || /^n\/?a$/i.test(t)) return null;
  const v = Number(t);
  if (!Number.isFinite(v) || !(v > 0)) return null;
  return v / VOL_UNIT_SCALE[unit];
}

export interface CubeParseResult {
  cube: SwaptionCube | null;
  /** Lines (1-based) that could not be read, with the reason. */
  problems: Array<{ line: number; reason: string }>;
  format: 'long' | 'matrix' | null;
}

const splitLine = (line: string) => line.split(/\t|;|,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.replace(/^"|"$/g, '').trim());

/**
 * Read a pasted cube (CSV / TSV as copied from a terminal or a spreadsheet):
 *
 * - long format: one quote per line, `expiry, tenor, strike, vol` (a header
 *   line is skipped; strike = spread in bp or "ATM");
 * - ATM matrix: a first line of tenors ("", "1Y", "2Y", ...) then one line per
 *   expiry ("1Y", vol, vol, ...).
 *
 * Vols are in `unit`. Axes are sorted (expiries and tenors by length,
 * strikes ascending); a node given twice keeps the last value.
 */
export function parseCubeText(
  text: string,
  meta: Pick<SwaptionCube, 'as_of_date' | 'swap_index_id' | 'volatility_type'> & { displacement?: number | null },
  unit: VolUnit,
): CubeParseResult {
  const lines = text.split(/\r?\n/).map((l, i) => ({ no: i + 1, cells: splitLine(l) })).filter((l) => l.cells.some((c) => c !== ''));
  const problems: CubeParseResult['problems'] = [];
  if (lines.length === 0) return { cube: null, problems: [{ line: 0, reason: 'nothing pasted' }], format: null };
  const first = lines[0].cells;
  const isMatrix = first.length >= 2 && (first[0] === '' || !parsePeriod(first[0]) || /expir/i.test(first[0])) && first.slice(1).every((c) => parsePeriod(c) !== null);
  const nodes: Array<{ e: Period; t: Period; k: number; v: number | null }> = [];
  if (isMatrix) {
    const tenors = first.slice(1).map((c) => parsePeriod(c) as Period);
    for (const { no, cells } of lines.slice(1)) {
      const e = parsePeriod(cells[0] ?? '');
      if (!e) {
        problems.push({ line: no, reason: `"${cells[0]}" is not an expiry (e.g. 1Y, 6M)` });
        continue;
      }
      tenors.forEach((t, j) => {
        const raw = cells[j + 1] ?? '';
        const v = parseVol(raw, unit);
        if (v === null && raw.trim() !== '' && raw.trim() !== '-') problems.push({ line: no, reason: `vol "${raw}" for ${periodText(t)} is not a positive number` });
        nodes.push({ e, t, k: 0, v });
      });
    }
  } else {
    for (const { no, cells } of lines) {
      if (cells.length < 4) {
        if (no === lines[0].no) continue;
        problems.push({ line: no, reason: 'expected expiry, tenor, strike, vol' });
        continue;
      }
      const e = parsePeriod(cells[0]);
      const t = parsePeriod(cells[1]);
      const k = parseSpread(cells[2]);
      if (!e || !t || k === null) {
        if (no === lines[0].no) continue; // a header line
        problems.push({ line: no, reason: !e ? `"${cells[0]}" is not an expiry` : !t ? `"${cells[1]}" is not a tenor` : `"${cells[2]}" is not a strike spread (bp or ATM)` });
        continue;
      }
      const v = parseVol(cells[3], unit);
      if (v === null) {
        problems.push({ line: no, reason: `vol "${cells[3]}" is not a positive number` });
        continue;
      }
      nodes.push({ e, t, k, v });
    }
  }
  const quoted = nodes.filter((n) => n.v !== null);
  if (quoted.length === 0) return { cube: null, problems: problems.length ? problems : [{ line: 0, reason: 'no vol read' }], format: isMatrix ? 'matrix' : 'long' };
  const uniq = (ps: Period[]) => ps.filter((p, i) => ps.findIndex((q) => samePeriod(p, q)) === i).sort((a, b) => periodYears(a) - periodYears(b));
  const expiries = uniq(nodes.map((n) => n.e));
  const tenors = uniq(nodes.map((n) => n.t));
  const strikes = Array.from(new Set(nodes.map((n) => Math.round(n.k * 1e8) / 1e8))).sort((a, b) => a - b);
  const vols = expiries.map(() => tenors.map(() => strikes.map((): number | null => null)));
  for (const n of nodes) {
    const i = expiries.findIndex((p) => samePeriod(p, n.e));
    const j = tenors.findIndex((p) => samePeriod(p, n.t));
    const k = strikes.indexOf(Math.round(n.k * 1e8) / 1e8);
    if (n.v !== null) vols[i][j][k] = n.v;
  }
  return {
    cube: { ...meta, displacement: meta.displacement ?? null, strike_kind: 'SpreadFromATM', expiries, tenors, strikes, vols },
    problems,
    format: isMatrix ? 'matrix' : 'long',
  };
}

/** The cube as long-format CSV (vols in `unit`): what the paste box reads back. */
export function cubeToCsv(cube: SwaptionCube, unit: VolUnit): string {
  const out = [`expiry,tenor,strike_bp,vol_${unit}`];
  cube.expiries.forEach((e, i) => cube.tenors.forEach((t, j) => cube.strikes.forEach((k, s) => {
    const v = cube.vols[i]?.[j]?.[s];
    if (v === null || v === undefined) return;
    out.push(`${periodText(e)},${periodText(t)},${cube.strike_kind === 'Absolute' ? k : Math.round(k * 1e4 * 100) / 100},${+(v * VOL_UNIT_SCALE[unit]).toPrecision(10)}`);
  })));
  return out.join('\n');
}

export interface CubeNode {
  i: number;
  j: number;
  k: number;
  expiry: Period;
  tenor: Period;
  strike: number;
  vol: number;
}

/** Every quoted node. */
export function quotedNodes(cube: SwaptionCube): CubeNode[] {
  const out: CubeNode[] = [];
  cube.expiries.forEach((expiry, i) => cube.tenors.forEach((tenor, j) => cube.strikes.forEach((strike, k) => {
    const v = cube.vols[i]?.[j]?.[k];
    if (typeof v === 'number' && Number.isFinite(v)) out.push({ i, j, k, expiry, tenor, strike, vol: v });
  })));
  return out;
}

/** Nodes without a quote ("1Y × 5Y at +50 bp"). */
export function missingNodes(cube: SwaptionCube): string[] {
  const out: string[] = [];
  cube.expiries.forEach((e, i) => cube.tenors.forEach((t, j) => cube.strikes.forEach((k, s) => {
    const v = cube.vols[i]?.[j]?.[s];
    if (!(typeof v === 'number' && Number.isFinite(v))) out.push(`${periodText(e)} × ${periodText(t)} at ${strikeText(k, cube.strike_kind)}`);
  })));
  return out;
}

export const isAtmOnly = (cube: SwaptionCube) => cube.strikes.length === 1 && cube.strikes[0] === 0 && cube.strike_kind === 'SpreadFromATM';

/** Strike range (lo, hi) of the quoted nodes of one (expiry, tenor) smile; null when none. */
export function quotedRange(cube: SwaptionCube, i: number, j: number): { lo: number; hi: number } | null {
  const ks = cube.strikes.filter((_, s) => {
    const v = cube.vols[i]?.[j]?.[s];
    return typeof v === 'number' && Number.isFinite(v);
  });
  return ks.length ? { lo: Math.min(...ks), hi: Math.max(...ks) } : null;
}

/** Set one node (a cube lab edit); returns a new cube. */
export function withVol(cube: SwaptionCube, i: number, j: number, k: number, vol: number | null): SwaptionCube {
  const vols = cube.vols.map((row, a) => (a !== i ? row : row.map((smile, b) => (b !== j ? smile : smile.map((v, c) => (c === k ? vol : v))))));
  return { ...cube, vols };
}

// --- from / to saved surfaces --------------------------------------------------

const literal = (c: MatrixCell | undefined): number | null => (typeof c === 'number' && Number.isFinite(c) && c > 0 ? c : null);
const linked = (c: MatrixCell | undefined) => typeof c === 'object' && c !== null;

/**
 * The quote cube of a saved swaption surface: a smile cube's or a SABR
 * calibration's market vols, an ATM matrix's grid (one strike, ATM).
 * Quote-linked cells are left empty (their values live in market data and
 * are resolved by the orchestrator at pricing time); `linkedCells` counts
 * them. Null for surfaces with no quote grid (constant, SABR parameters).
 */
export function cubeFromSurface(spec: VolSurfaceSpec, swapIndexId: string): { cube: SwaptionCube; linkedCells: number } | null {
  const shape = spec.base?.shape;
  const expiries = spec.axes_expiries ?? [];
  const tenors = spec.axes_tenors ?? [];
  if (expiries.length === 0 || tenors.length === 0) return null;
  let linkedCells = 0;
  const meta = {
    as_of_date: spec.base?.reference_date ?? '',
    swap_index_id: ((spec as unknown as { swap_index_id?: string }).swap_index_id || swapIndexId),
    volatility_type: (spec.base?.volatility_type ?? 'Normal') as CubeVolatilityType,
    displacement: spec.base?.displacement ?? null,
  };
  const read = (c: MatrixCell | undefined) => {
    if (linked(c)) linkedCells += 1;
    return literal(c);
  };
  if (shape === 'AtmMatrix2D' && spec.grid) {
    const vols = expiries.map((_, i) => tenors.map((__, j) => [read(spec.grid?.[i]?.[j])]));
    return { cube: { ...meta, strike_kind: 'SpreadFromATM', expiries, tenors, strikes: [0], vols }, linkedCells };
  }
  const tensor = shape === 'SmileCube3D' ? spec.smile_cube_vols : shape === 'SabrCalibrate' ? spec.sabr_market_vols : undefined;
  const strikes = spec.axes_strikes ?? [];
  if (!tensor || strikes.length === 0) return null;
  const vols = expiries.map((_, i) => tenors.map((__, j) => strikes.map((___, k) => read(tensor[i]?.[j]?.[k]))));
  const strikeKind = shape === 'SmileCube3D' && spec.strike_kind === 'Absolute' ? 'Absolute' : 'SpreadFromATM';
  return { cube: { ...meta, strike_kind: strikeKind, expiries, tenors, strikes, vols }, linkedCells };
}

/** How a cube becomes a surface (step 2). */
export type CubeFitMethod = 'cube' | 'sabr';

export const BASE_CONVENTIONS = { calendar: 'TARGET', business_day_convention: 'ModifiedFollowing', day_counter: 'Actual365Fixed' } as const;

/**
 * The surface spec a cube makes: "use the cube as the surface" = an ATM
 * matrix (ATM-only cube) or a smile cube; "SABR" = a SABR calibration on the
 * cube (the engine fits α, ρ, ν per node; β fixed). Refuses a cube with
 * missing nodes (the engine needs every node of the grid).
 */
export function surfaceFromCube(
  cube: SwaptionCube,
  id: string,
  method: CubeFitMethod,
  sabr: { betaFixed: boolean; betaValue: number; vegaWeighted: boolean } = { betaFixed: true, betaValue: 0.5, vegaWeighted: false },
): VolSurfaceSpec {
  const missing = missingNodes(cube);
  if (missing.length > 0) {
    throw new Error(`The cube has ${missing.length} node(s) without a quote (first: ${missing[0]}); fill them or remove that strike / tenor before fitting.`);
  }
  const base = {
    reference_date: cube.as_of_date,
    ...BASE_CONVENTIONS,
    volatility_type: cube.volatility_type,
    ...(cube.volatility_type === 'ShiftedLognormal' && cube.displacement != null ? { displacement: cube.displacement } : {}),
  };
  const vols = cube.vols as number[][][];
  const common = { id, payload_type: 'SwaptionVolSpec' as const, axes_expiries: cube.expiries, axes_tenors: cube.tenors, swap_index_id: cube.swap_index_id };
  if (method === 'sabr') {
    if (cube.volatility_type === 'Normal') throw new Error('SABR calibration takes lognormal or shifted lognormal vols; this cube is in normal vols. Use the cube as the surface instead.');
    if (cube.strikes.length < 3) throw new Error('SABR calibration needs at least three strikes per smile.');
    return {
      ...common,
      base: { ...base, shape: 'SabrCalibrate' },
      axes_strikes: cube.strikes,
      sabr_market_vols: vols,
      sabr_calibration_options: { beta_fixed: sabr.betaFixed, beta_value: sabr.betaValue, vega_weighted_smile_fit: sabr.vegaWeighted },
    } as unknown as VolSurfaceSpec;
  }
  if (isAtmOnly(cube)) {
    return { ...common, base: { ...base, shape: 'AtmMatrix2D' }, grid: vols.map((row) => row.map((smile) => smile[0])) } as unknown as VolSurfaceSpec;
  }
  return {
    ...common,
    base: { ...base, shape: 'SmileCube3D' },
    axes_strikes: cube.strikes,
    strike_kind: cube.strike_kind,
    smile_cube_vols: vols,
  } as unknown as VolSurfaceSpec;
}

/** The body of `POST /v1/option-sheets` for a cube. */
export function cubeSheetBody(cube: SwaptionCube, name: string, currency: string, source: string) {
  return {
    name,
    kind: 'swaption_cube' as const,
    currency,
    cube: { ...cube, displacement: cube.displacement ?? null, note: cube.note ?? null },
    provenance: { source, license: 'unknown (user supplied)' },
  };
}
