/**
 * Fitted vs extrapolated regions of a calibrated grid. The engine returns a
 * strike × expiry grid much wider than the quotes it fitted (e.g. 1250–3750
 * on a 17-day expiry quoted 2435–2560); the grid's `local_vol_strike_min/max`
 * clamp (quoted ± 5 sd) is NOT the fitted region. The fitted region of an
 * expiry = [min, max] strike of the quotes the calibration used:
 *   - the validate fit's quotes of that expiry when present (what was fitted), else
 *   - the sheet's lines of that expiry minus the calibration's `dropped` lines.
 * Grid nodes inside it are "fitted", outside "extrapolated (no quotes)".
 * Pure reshaping: the vols are the engine's; nothing is recomputed.
 */
import type { FitQuote, OptionQuoteLine, SurfaceExpiry } from './types';

export interface FittedRange {
  lo: number;
  hi: number;
  source: 'fit' | 'sheet';
}

export interface RegionInfo {
  /** Usable expiry → fitted strike range; null = usable but no quote left; no key = unknown. */
  ranges: Map<string, FittedRange | null>;
  /** Expiries the calibration did not use (`usable: false`), with the engine's reason. */
  unusable: Array<{ expiry: string; reason: string }>;
  /** False when neither sheet lines nor fit quotes were given (the region cannot be known). */
  known: boolean;
}

type StrikeAt = { expiry: string; strike?: number };

function strikesByExpiry(rows: StrikeAt[] | null | undefined): Map<string, number[]> {
  const by = new Map<string, number[]>();
  for (const r of rows ?? []) {
    if (typeof r.strike !== 'number' || !Number.isFinite(r.strike)) continue;
    const list = by.get(r.expiry);
    if (list) list.push(r.strike);
    else by.set(r.expiry, [r.strike]);
  }
  return by;
}

const span = (ks: number[]): { lo: number; hi: number } => ({ lo: Math.min(...ks), hi: Math.max(...ks) });

/** Fitted strike range per calibrated expiry (see the module comment). */
export function fittedRegions(
  expiries: SurfaceExpiry[] | undefined,
  sheetQuotes?: Array<Pick<OptionQuoteLine, 'expiry' | 'strike'>> | null,
  fitQuotes?: Array<Pick<FitQuote, 'expiry' | 'strike'>> | null,
): RegionInfo {
  const sheetBy = strikesByExpiry(sheetQuotes);
  const fitBy = strikesByExpiry(fitQuotes);
  const known = sheetBy.size > 0 || fitBy.size > 0;
  const ranges = new Map<string, FittedRange | null>();
  const unusable: RegionInfo['unusable'] = [];
  for (const e of expiries ?? []) {
    if (e.usable === false) {
      unusable.push({ expiry: e.expiry, reason: e.dropped_reason ?? e.dropped?.[0]?.reason ?? 'not used' });
      continue;
    }
    const fit = fitBy.get(e.expiry);
    if (fit && fit.length > 0) {
      ranges.set(e.expiry, { ...span(fit), source: 'fit' });
      continue;
    }
    const sheet = sheetBy.get(e.expiry);
    if (!sheet) {
      if (known && sheetBy.size > 0) ranges.set(e.expiry, null);
      continue;
    }
    const dropped = e.dropped ?? [];
    // A dropped entry without a strike drops the whole expiry.
    if (dropped.some((d) => d.strike === undefined && (d.expiry === undefined || d.expiry === e.expiry))) {
      ranges.set(e.expiry, null);
      continue;
    }
    const out = new Set(dropped.filter((d) => d.expiry === undefined || d.expiry === e.expiry).map((d) => d.strike as number));
    const kept = sheet.filter((k) => !out.has(k));
    ranges.set(e.expiry, kept.length > 0 ? { ...span(kept), source: 'sheet' } : null);
  }
  return { ranges, unusable, known };
}

export type NodeStatus = 'fitted' | 'extrapolated' | 'unknown';

export interface EdgePoint {
  strike: number;
  time: number;
  /** Decimal vol at the edge strike, linear between the two neighbouring grid nodes (display only). */
  vol: number;
  expiry: string;
}

export interface SurfaceView {
  strikes: number[];
  rows: Array<{ expiry: string; time: number; range: FittedRange | null | undefined }>;
  /** Every node, decimal vols. */
  all: number[][];
  /** Nodes inside the fitted range (rows with an unknown range: every node); null elsewhere. */
  fitted: Array<Array<number | null>>;
  /** Nodes outside the fitted range, plus the edge node on each side so both parts join; null elsewhere. */
  extrapolated: Array<Array<number | null>>;
  /**
   * The fitted nodes plus a one-node halo (extrapolated nodes next to a
   * fitted one, diagonals and the neighbouring rows included); null
   * elsewhere. Drawn when the extrapolation is hidden: a plotly surface draws
   * a cell only when its four corners are set, so without the halo every cell
   * between two rows whose fitted ranges differ would be a hole.
   */
  halo: Array<Array<number | null>>;
  status: NodeStatus[][];
  /** Fitted edges per row (lo side, hi side). */
  edges: { lo: EdgePoint[]; hi: EdgePoint[] };
  /** Grid rows left out: expiries the calibration did not use. */
  omitted: Array<{ expiry: string; reason: string }>;
  /** Rows whose fitted range is unknown (drawn as fitted). */
  unknownRows: string[];
  extrapolatedNodes: number;
  /** [min, max] decimal vol over the fitted nodes (null: none). */
  fittedVolRange: [number, number] | null;
  /** [min, max] strike of the fitted ranges inside the grid (null: none). */
  fittedStrikeRange: [number, number] | null;
  /** True when a fitted region is known (else the grid is drawn as returned). */
  hasRegions: boolean;
}

function volAt(strikes: number[], vols: number[], k: number): number {
  if (k <= strikes[0]) return vols[0];
  const n = strikes.length - 1;
  if (k >= strikes[n]) return vols[n];
  for (let i = 1; i <= n; i++) {
    if (k <= strikes[i]) {
      const w = (k - strikes[i - 1]) / (strikes[i] - strikes[i - 1]);
      return vols[i - 1] + w * (vols[i] - vols[i - 1]);
    }
  }
  return vols[n];
}

/** Non-extrapolated nodes plus every node within one step (8-neighbourhood) of one. */
function haloRows(all: number[][], status: NodeStatus[][]): Array<Array<number | null>> {
  const keep = (i: number, k: number) => status[i]?.[k] !== undefined && status[i][k] !== 'extrapolated';
  return all.map((row, i) => row.map((v, k) => {
    if (!Number.isFinite(v)) return null;
    for (let di = -1; di <= 1; di++) {
      for (let dk = -1; dk <= 1; dk++) {
        if (keep(i + di, k + dk)) return v;
      }
    }
    return null;
  }));
}

/**
 * The grid split into its fitted and extrapolated parts. `times[i]` = time of
 * grid row i. Rows of unusable expiries are left out; with no region info the
 * whole grid is "fitted" (drawn as returned) and `hasRegions` is false.
 */
export function surfaceView(
  grid: { strikes: number[]; expiries: string[]; z: number[][] },
  times: number[],
  regions: RegionInfo | null | undefined,
): SurfaceView {
  const { strikes } = grid;
  const unusable = new Map((regions?.unusable ?? []).map((u) => [u.expiry, u.reason]));
  const hasRegions = !!regions && regions.known;
  const view: SurfaceView = {
    strikes,
    rows: [],
    all: [],
    fitted: [],
    extrapolated: [],
    halo: [],
    status: [],
    edges: { lo: [], hi: [] },
    omitted: [],
    unknownRows: [],
    extrapolatedNodes: 0,
    fittedVolRange: null,
    fittedStrikeRange: null,
    hasRegions,
  };
  let vMin = Infinity;
  let vMax = -Infinity;
  let kMin = Infinity;
  let kMax = -Infinity;
  grid.expiries.forEach((expiry, i) => {
    if (unusable.has(expiry)) {
      view.omitted.push({ expiry, reason: unusable.get(expiry)! });
      return;
    }
    const row = grid.z[i] ?? [];
    const time = times[i];
    const range = hasRegions ? regions!.ranges.get(expiry) : undefined;
    if (hasRegions && range === undefined) view.unknownRows.push(expiry);
    const status: NodeStatus[] = strikes.map((k) => {
      if (!hasRegions || range === undefined) return 'unknown';
      if (range === null) return 'extrapolated';
      return k >= range.lo && k <= range.hi ? 'fitted' : 'extrapolated';
    });
    const fitted = row.map((v, k) => (status[k] === 'extrapolated' ? null : v));
    // The extrapolated part keeps the nearest fitted node on each side so the two parts join.
    const extrap = row.map((v, k) => {
      if (status[k] === 'extrapolated') return v;
      if (status[k] === 'unknown') return null;
      return status[k - 1] === 'extrapolated' || status[k + 1] === 'extrapolated' ? v : null;
    });
    status.forEach((s, k) => {
      if (s === 'extrapolated') view.extrapolatedNodes += 1;
      else if (Number.isFinite(row[k])) {
        vMin = Math.min(vMin, row[k]);
        vMax = Math.max(vMax, row[k]);
      }
    });
    if (range && strikes.length > 0) {
      // Drawn on the grid: a quoted range wider than the grid stops at its last node.
      const lo = Math.max(range.lo, strikes[0]);
      const hi = Math.min(range.hi, strikes[strikes.length - 1]);
      kMin = Math.min(kMin, lo);
      kMax = Math.max(kMax, hi);
      view.edges.lo.push({ strike: lo, time, vol: volAt(strikes, row, lo), expiry });
      view.edges.hi.push({ strike: hi, time, vol: volAt(strikes, row, hi), expiry });
    } else if (range === undefined) {
      kMin = Math.min(kMin, strikes[0] ?? Infinity);
      kMax = Math.max(kMax, strikes[strikes.length - 1] ?? -Infinity);
    }
    view.rows.push({ expiry, time, range });
    view.all.push(row);
    view.fitted.push(fitted);
    view.extrapolated.push(extrap);
    view.status.push(status);
  });
  view.halo = haloRows(view.all, view.status);
  if (vMin <= vMax) view.fittedVolRange = [vMin, vMax];
  if (kMin <= kMax) view.fittedStrikeRange = [kMin, kMax];
  return view;
}
