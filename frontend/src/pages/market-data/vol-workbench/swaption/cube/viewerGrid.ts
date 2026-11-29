/**
 * Swaption samples in the shapes of the shared viewer and the residual
 * summary. Pure reshaping: the vols are the engine's.
 *
 * - `cubeViewerGrid`: one tenor of a cube sample as the viewer's strike ×
 *   expiry grid, strikes in bp of spread from the ATM forward; the fitted
 *   region of an expiry = the spreads quoted on that (expiry, tenor) smile.
 * - `sampleViewerGrid`: a sampler result (the old "Sample at my own grid")
 *   at one tenor (strike axis) or, with a single strike, across tenors.
 * - `cubeResidualNodes`: model − quote at every quoted node.
 */
import type { VolSurfaceSampleResult } from '../../../../../lib/quantra-types';
import type { RegionInfo } from '../../equity/surfaceRegions';
import type { ResidualNode } from '../../pipeline/residuals';
import { directMap } from '../../equity/surfaceSlices';
import type { ViewerAxes } from '../../viewers/SurfaceViewer';
import { periodText, periodYears, quotedRange, strikeText, type SwaptionCube } from './cube';
import type { CubeSample } from './runSample';

export interface ViewerGrid {
  strikes: number[];
  expiries: string[];
  z: number[][];
}

const bp = (k: number) => Math.round(k * 1e4 * 100) / 100;

export function cubeViewerGrid(sample: CubeSample, cube: SwaptionCube, tenorIdx: number): { grid: ViewerGrid; regions: RegionInfo; forwards: Map<string, number> } {
  const strikes = sample.spreads.map(bp);
  const z = sample.dates.map((_, i) => sample.spreads.map((__, k) => {
    const v = sample.vols[i]?.[tenorIdx]?.[k];
    return v === null || v === undefined ? Number.NaN : v;
  }));
  const ranges: RegionInfo['ranges'] = new Map();
  sample.dates.forEach((d, i) => {
    const r = quotedRange(cube, i, tenorIdx);
    ranges.set(d, r ? { lo: bp(r.lo), hi: bp(r.hi), source: 'sheet' } : null);
  });
  const forwards = new Map(sample.dates.map((d, i) => [d, sample.forwards[i]?.[tenorIdx] ?? Number.NaN]));
  return { grid: { strikes, expiries: sample.dates, z }, regions: { ranges, unusable: [], known: true }, forwards };
}

/** Axes of a swaption grid on spreads (bp); the term-structure levels are the grid spreads. */
export function spreadAxes(levels: number[], tenorLabel: string): ViewerAxes {
  return {
    strikeTitle: 'Spread from ATM (bp)',
    strikeHover: 'spread',
    levels,
    atm: levels.includes(0) ? 0 : levels[Math.floor(levels.length / 2)] ?? 0,
    levelLabel: 'Spread (bp)',
    fmtLevel: (l) => `${l > 0 ? '+' : ''}${l}`,
    map: directMap(levels),
    termTitle: (level, atm) => `Term structure at ${atm ? 'ATM' : `ATM ${level} bp`} · tenor ${tenorLabel}`,
  };
}

/** Axes of a grid across tenors (years) at one strike. */
export function tenorAxes(levels: number[], strikeLabel: string): ViewerAxes {
  return {
    strikeTitle: 'Tenor (years)',
    strikeHover: 'tenor',
    levels,
    atm: levels[0] ?? 0,
    levelLabel: 'Tenor (y)',
    fmtLevel: (l) => `${+l.toFixed(4)}`,
    map: directMap(levels),
    termTitle: (level) => `Term structure at tenor ${level}y · ${strikeLabel}`,
  };
}

/** Absolute strike axis of a sampler result (rates in percent). */
export function absoluteAxes(levels: number[], tenorLabel: string): ViewerAxes {
  return {
    strikeTitle: 'Strike (%)',
    strikeHover: 'K',
    levels,
    atm: levels[Math.floor(levels.length / 2)] ?? 0,
    levelLabel: 'Strike (%)',
    fmtLevel: (l) => `${+l.toFixed(4)}`,
    map: directMap(levels),
    termTitle: (level) => `Term structure at strike ${level}% · tenor ${tenorLabel}`,
  };
}

const unitYears = (u: number | string): number => {
  // FlatBuffers TimeUnit numbers on the wire (Days 0 .. Years 8) or names.
  const name = typeof u === 'string' ? u : ({ 0: 'Days', 5: 'Months', 7: 'Weeks', 8: 'Years' } as Record<number, string>)[u];
  return name === 'Days' ? 1 / 365 : name === 'Weeks' ? 7 / 365 : name === 'Months' ? 1 / 12 : 1;
};

/**
 * A sampler (Cube) result as a viewer grid: with several strikes, the strike
 * × expiry grid at `tenorIdx` (strikes in bp when the axis is spreads, in
 * percent when absolute); with one strike, expiry × tenor (tenors in years).
 * No fitted region (a sampled grid has no quotes to mark one).
 */
export function sampleViewerGrid(sample: VolSurfaceSampleResult, tenorIdx: number, spreadAxis: boolean): { grid: ViewerGrid; mode: 'strike' | 'tenor'; levels: number[] } | null {
  const nE = sample.n_expiries ?? 0;
  const nT = sample.n_tenors ?? 0;
  const nS = sample.n_strikes ?? 0;
  const vols = sample.vols ?? [];
  const expiries = sample.expiries ?? [];
  if (nE < 1 || vols.length !== nE * Math.max(nT, 1) * nS || expiries.length !== nE) return null;
  const at = (i: number, j: number, k: number) => {
    const v = vols[(i * Math.max(nT, 1) + j) * nS + k];
    return Number.isFinite(v) ? v : Number.NaN;
  };
  if (nS > 1) {
    const j = Math.min(Math.max(0, tenorIdx), Math.max(0, nT - 1));
    const strikes = (sample.strikes ?? []).map((k) => (spreadAxis ? bp(k) : Math.round(k * 100 * 1e6) / 1e6));
    return { grid: { strikes, expiries, z: expiries.map((_, i) => strikes.map((__, k) => at(i, j, k))) }, mode: 'strike', levels: strikes };
  }
  const tenors = (sample.tenors ?? []).map((t) => +(t.n * unitYears(t.unit as number | string)).toFixed(6));
  if (tenors.length < 2) return null;
  return { grid: { strikes: tenors, expiries, z: expiries.map((_, i) => tenors.map((__, j) => at(i, j, 0))) }, mode: 'tenor', levels: tenors };
}

/** Residual nodes (model − quote) at every quoted node of the cube. */
export function cubeResidualNodes(cube: SwaptionCube, sample: CubeSample): ResidualNode[] {
  const out: ResidualNode[] = [];
  cube.expiries.forEach((e, i) => cube.tenors.forEach((t, j) => cube.strikes.forEach((k, s) => {
    const q = cube.vols[i]?.[j]?.[s];
    if (typeof q !== 'number' || !Number.isFinite(q)) return;
    const at = sample.spreads.findIndex((x) => Math.abs(x - k) < 1e-10);
    const m = at >= 0 ? sample.vols[i]?.[j]?.[at] ?? null : null;
    out.push({
      row: periodText(e),
      rowTime: periodYears(e),
      col: periodText(t),
      strike: strikeText(k, cube.strike_kind),
      atm: k === 0 && cube.strike_kind === 'SpreadFromATM',
      quote: q,
      model: m,
    });
  })));
  return out;
}
