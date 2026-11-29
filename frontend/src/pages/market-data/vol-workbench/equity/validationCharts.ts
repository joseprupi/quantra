/**
 * Validate response → chart series (residual map, fit heatmap, at-the-money
 * error term structure, Monte Carlo vs the bid/ask, and the step-2 fields:
 * bid/ask vols, strike clamps, scanned local-vol grid).
 *
 * Pure reshaping: grouping, sorting, unit scaling (decimal vol → vol points,
 * a share → percent, a price distance → standard errors) and the difference
 * of two vols the engine returned for the same quote. No implied vol, no
 * price: every number comes from the response. Absent fields stay absent
 * (null in the series), never 0.
 */
import { pivotBands } from './mapping';
import type { AtmError, BandCell, ClampEdge, FitQuote, LocalVolGridRow, SimulationQuote } from './types';

// --- colour ---------------------------------------------------------------------

/**
 * Sequential palette by maturity (short → long): viridis from 0.2 to 1.0, the
 * dark purple end dropped so every step reads on the portal's dark cards.
 */
const RAMP = ['#3e4989', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6ece58', '#b5de2b', '#fde725'];

function hexToRgb(h: string): [number, number, number] {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Colour of step i of n on the maturity ramp (evenly spread, ends included). */
export function rampColor(i: number, n: number): string {
  if (n <= 1) return RAMP[Math.floor(RAMP.length / 2)];
  const pos = (i / (n - 1)) * (RAMP.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(RAMP.length - 1, lo + 1);
  const f = pos - lo;
  const a = hexToRgb(RAMP[lo]);
  const b = hexToRgb(RAMP[hi]);
  const c = a.map((v, k) => Math.round(v + (b[k] - v) * f));
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

// --- maturity buckets ---------------------------------------------------------------

export interface MaturityBucket {
  key: string;
  label: string;
  lo?: number;
  hi?: number;
  color: string;
}

const yrs = (t: number) => `${Number(t.toFixed(3))}y`;

/**
 * The maturity buckets of the response (`inputs_echo.maturity_edges`, the
 * same edges as the band table), short to long, each with its ramp colour.
 * All buckets are returned (colours stay stable when a filter hides some).
 */
export function maturityBuckets(edges: number[] | undefined): MaturityBucket[] {
  const e = (edges ?? []).filter((x) => Number.isFinite(x)).slice().sort((a, b) => a - b);
  const out: Array<Omit<MaturityBucket, 'color'>> = [];
  if (e.length === 0) {
    out.push({ key: 'all', label: 'all maturities' });
  } else {
    out.push({ key: `-|${e[0]}`, label: `< ${yrs(e[0])}`, hi: e[0] });
    for (let i = 0; i + 1 < e.length; i++) out.push({ key: `${e[i]}|${e[i + 1]}`, label: `${yrs(e[i])} – ${yrs(e[i + 1])}`, lo: e[i], hi: e[i + 1] });
    out.push({ key: `${e[e.length - 1]}|-`, label: `≥ ${yrs(e[e.length - 1])}`, lo: e[e.length - 1] });
  }
  return out.map((b, i) => ({ ...b, color: rampColor(i, out.length) }));
}

/** Bucket of a quote time (lo inclusive, hi exclusive); the first bucket when the time is absent. */
export function bucketOf(time: number | undefined, buckets: MaturityBucket[]): MaturityBucket {
  if (time === undefined) return buckets[0];
  return buckets.find((b) => (b.lo === undefined || time >= b.lo) && (b.hi === undefined || time < b.hi)) ?? buckets[buckets.length - 1];
}

// --- 1. residual map --------------------------------------------------------------

export interface ResidualPoint {
  expiry: string;
  time?: number;
  strike: number;
  moneyness?: number;
  type?: string;
  bid?: number;
  ask?: number;
  midVolPct?: number;
  surfaceVolPct?: number;
  /** Surface vol − market mid vol, vol points (the engine's `vol_error` × 100). */
  errorPts?: number;
  inside: boolean;
  bucket: string;
  bidVolPct?: number;
  askVolPct?: number;
  /**
   * The quote's spread on the residual axis: bid vol − mid vol and ask vol −
   * mid vol (vol points), so the surface is inside the quote's bid/ask (in
   * vol) exactly when the point lies on its bar. Null unless the engine
   * returned both `bid_vol` and `ask_vol` (absent on a zero bid): no bar.
   */
  spreadLo: number | null;
  spreadHi: number | null;
}

const pct = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? undefined : v * 100);

export function residualPoints(quotes: FitQuote[] | undefined, buckets: MaturityBucket[]): ResidualPoint[] {
  return (quotes ?? []).map((q) => {
    const mid = q.market_vol;
    const both = q.bid_vol !== undefined && q.ask_vol !== undefined && mid !== undefined;
    return {
      expiry: q.expiry,
      time: q.time,
      strike: q.strike,
      moneyness: q.moneyness,
      type: q.option_type,
      bid: q.bid,
      ask: q.ask,
      midVolPct: pct(q.market_vol),
      surfaceVolPct: pct(q.model_vol),
      errorPts: pct(q.vol_error),
      inside: q.inside_spread !== false,
      bucket: bucketOf(q.time, buckets).key,
      bidVolPct: pct(q.bid_vol),
      askVolPct: pct(q.ask_vol),
      spreadLo: both ? (q.bid_vol! - mid!) * 100 : null,
      spreadHi: both ? (q.ask_vol! - mid!) * 100 : null,
    };
  });
}

/** True when the response carries the bid/ask vols on at least one quote. */
export const hasSpreadVols = (quotes: FitQuote[] | undefined) => (quotes ?? []).some((q) => q.bid_vol !== undefined || q.ask_vol !== undefined);

/**
 * Spread bars of a point list as one line trace: a vertical segment per
 * quote from (bid vol − mid) to (ask vol − mid) at its moneyness, segments
 * separated by nulls. Quotes without both vols (or without moneyness) get no
 * segment.
 */
export function spreadSegments(points: Array<Pick<ResidualPoint, 'moneyness' | 'spreadLo' | 'spreadHi'>>): { x: Array<number | null>; y: Array<number | null>; count: number } {
  const x: Array<number | null> = [];
  const y: Array<number | null> = [];
  let count = 0;
  for (const p of points) {
    if (p.spreadLo === null || p.spreadHi === null || p.moneyness === undefined) continue;
    x.push(p.moneyness, p.moneyness, null);
    y.push(p.spreadLo, p.spreadHi, null);
    count++;
  }
  return { x, y, count };
}

export interface ResidualFilter {
  expiryFrom?: string;
  expiryTo?: string;
  type: 'all' | 'Call' | 'Put';
  outsideOnly: boolean;
}

export function filterResiduals<P extends { expiry: string; type?: string; inside: boolean }>(points: P[], f: ResidualFilter): P[] {
  return points.filter((p) =>
    (!f.expiryFrom || p.expiry >= f.expiryFrom) &&
    (!f.expiryTo || p.expiry <= f.expiryTo) &&
    (f.type === 'all' || p.type === f.type) &&
    (!f.outsideOnly || !p.inside),
  );
}

export interface PointGroup<P> {
  name: string;
  bucket: MaturityBucket;
  inside: boolean;
  points: P[];
}

/**
 * One group per maturity bucket × inside/outside (scattergl traces: colour =
 * bucket, marker = inside or not), short to long, inside first. Empty groups
 * are dropped.
 */
export function groupByBucket<P extends { bucket: string; inside: boolean }>(
  points: P[],
  buckets: MaturityBucket[],
  insideLabel: string,
  outsideLabel: string,
): Array<PointGroup<P>> {
  const out: Array<PointGroup<P>> = [];
  for (const b of buckets) {
    for (const inside of [true, false]) {
      const pts = points.filter((p) => p.bucket === b.key && p.inside === inside);
      if (pts.length > 0) out.push({ name: `${b.label} · ${inside ? insideLabel : outsideLabel}`, bucket: b, inside, points: pts });
    }
  }
  return out;
}

/** Sorted distinct expiries of a point list. */
export const expiriesOf = (points: Array<{ expiry: string }>) => Array.from(new Set(points.map((p) => p.expiry))).sort();

// --- 2. fit heatmap ------------------------------------------------------------------

export interface BandHeatmap {
  /** Moneyness bands (K / F), low to high. */
  x: string[];
  /** Maturity buckets, short to long. */
  y: string[];
  /** Percent inside (fit) / within the noise (Monte Carlo); null = no quote in the cell. */
  z: Array<Array<number | null>>;
  /** Cell text: RMS vol error and count; '' for an empty cell. */
  text: string[][];
  /** Hover detail. */
  hover: string[][];
}

const fmtPts = (v: number | undefined) => (v === undefined ? '—' : (v * 100).toFixed(2));

/**
 * The band × bucket list as a heatmap. Fit: colour = share inside the
 * bid/ask. Monte Carlo: share within the noise (`within_noise`), the test of
 * its verdict; the strict `inside` share when the cell has no noise count.
 */
export function bandHeatmap(bands: BandCell[] | undefined, mode: 'fit' | 'mc'): BandHeatmap | null {
  const t = pivotBands(bands);
  if (t.rows.length === 0) return null;
  const z: BandHeatmap['z'] = [];
  const text: string[][] = [];
  const hover: string[][] = [];
  for (const r of t.rows) {
    const zr: Array<number | null> = [];
    const tr: string[] = [];
    const hr: string[] = [];
    for (const c of t.columns) {
      const cell = r.cells[c.key];
      if (!cell || cell.count === 0) {
        zr.push(null);
        tr.push('');
        hr.push(`T ${r.label}, K/F ${c.label}: no quote`);
        continue;
      }
      const ok = mode === 'mc' ? (cell.within_noise ?? cell.inside) : cell.inside;
      const share = ok === undefined ? null : (100 * ok) / cell.count;
      zr.push(share);
      tr.push(`${fmtPts(cell.rms_vol_error)} · n ${cell.count}`);
      hr.push(
        `T ${r.label}, K/F ${c.label}<br>${ok ?? '—'} of ${cell.count} ${mode === 'mc' ? 'within the noise' : 'inside the bid/ask'}` +
          `${share === null ? '' : ` (${share.toFixed(1)} %)`}<br>RMS vol error ${fmtPts(cell.rms_vol_error)} vol pts · max ${fmtPts(cell.max_abs_vol_error)}`,
      );
    }
    z.push(zr);
    text.push(tr);
    hover.push(hr);
  }
  return { x: t.columns.map((c) => c.label), y: t.rows.map((r) => r.label), z, text, hover };
}

// --- 3. at-the-money error term structure ----------------------------------------------

export interface AtmPoint {
  expiry: string;
  time?: number;
  strike?: number;
  marketVolPct?: number;
  modelVolPct?: number;
  errorPts?: number;
}

/** The engine's at-the-money error per expiry, in expiry order, vol points. */
export function atmSeries(atm: AtmError[] | undefined): AtmPoint[] {
  return (atm ?? [])
    .slice()
    .sort((a, b) => a.expiry.localeCompare(b.expiry))
    .map((a) => ({
      expiry: a.expiry,
      time: a.time,
      strike: a.strike,
      marketVolPct: pct(a.market_vol),
      modelVolPct: pct(a.model_vol),
      errorPts: pct(a.vol_error),
    }));
}

/** The verdict's at-the-money pass line (|error| ≤ 0.5 vol point, stated in the fit verdict). */
export const ATM_PASS_PTS = 0.5;

// --- 4. Monte Carlo vs the quotes --------------------------------------------------------

/** The noise band of the Monte Carlo verdict (bid − 3.5 SE ≤ MC ≤ ask + 3.5 SE). */
export const MC_NOISE_SE = 3.5;

export interface McPoint {
  expiry: string;
  time?: number;
  strike: number;
  moneyness?: number;
  type?: string;
  bid?: number;
  ask?: number;
  mid?: number;
  mcPrice?: number;
  se?: number;
  midVolPct?: number;
  mcVolPct?: number;
  /** MC price − mid in standard errors (`price_error` / `standard_error`); null when the SE is absent or 0. */
  ySe: number | null;
  /** MC vol − market mid vol in vol points (`vol_error` × 100); null when the MC vol did not solve. */
  yPts: number | null;
  /** The engine's noise test (`within_noise`). */
  inside: boolean;
  bucket: string;
}

export function mcPoints(quotes: SimulationQuote[] | undefined, buckets: MaturityBucket[]): McPoint[] {
  return (quotes ?? []).map((q) => ({
    expiry: q.expiry,
    time: q.time,
    strike: q.strike,
    moneyness: q.moneyness,
    type: q.option_type,
    bid: q.bid,
    ask: q.ask,
    mid: q.mid,
    mcPrice: q.mc_price,
    se: q.standard_error,
    midVolPct: pct(q.market_vol),
    mcVolPct: pct(q.mc_vol),
    ySe: q.price_error !== undefined && q.standard_error !== undefined && q.standard_error > 0 ? q.price_error / q.standard_error : null,
    yPts: q.vol_error === undefined ? null : q.vol_error * 100,
    inside: q.within_noise !== false,
    bucket: bucketOf(q.time, buckets).key,
  }));
}

// --- 5. bid/ask vol band, strike clamps, scanned local-vol grid -------------------------------

export interface SmileBandRun {
  strikes: number[];
  /** Bid and ask vols (decimal), as the engine returned them. */
  bid: number[];
  ask: number[];
}

/**
 * The bid/ask vols of one smile, by strike, as runs of consecutive quotes
 * that have both (a quote without one — a zero bid — breaks the band: no
 * shading is drawn across it). Null when no quote of the expiry has both.
 */
export function smileBand(quotes: FitQuote[] | undefined, expiry: string): { runs: SmileBandRun[]; quotes: number; withBoth: number } | null {
  const qs = (quotes ?? []).filter((q) => q.expiry === expiry).sort((a, b) => a.strike - b.strike);
  const runs: SmileBandRun[] = [];
  let cur: SmileBandRun | null = null;
  let withBoth = 0;
  for (const q of qs) {
    if (q.bid_vol === undefined || q.ask_vol === undefined) {
      cur = null;
      continue;
    }
    if (!cur) {
      cur = { strikes: [], bid: [], ask: [] };
      runs.push(cur);
    }
    cur.strikes.push(q.strike);
    cur.bid.push(q.bid_vol);
    cur.ask.push(q.ask_vol);
    withBoth++;
  }
  return runs.length === 0 ? null : { runs, quotes: qs.length, withBoth };
}

/**
 * The strike clamp the note applies at an expiry (`arbitrage.clamp_edges`):
 * its `PerExpiry` edge, else the `Surface` edge for that expiry, else the one
 * without expiry, else any `Surface` edge (one range for the whole surface). Null when the response has none (absent field, or an
 * unclamped surface: a constant or term vol, a payload without strike limits).
 */
export function clampFor(edges: ClampEdge[] | undefined, expiry: string): { min?: number; max?: number; scope: string } | null {
  const list = edges ?? [];
  const e = list.find((c) => c.scope === 'PerExpiry' && c.expiry === expiry)
    ?? list.find((c) => c.scope === 'Surface' && c.expiry === expiry)
    ?? list.find((c) => c.scope === 'Surface' && c.expiry === undefined)
    // `Surface` applies to every expiry (the engine repeats it per surface expiry,
    // which need not be the quote's).
    ?? list.find((c) => c.scope === 'Surface');
  if (!e || (e.strike_min === undefined && e.strike_max === undefined)) return null;
  return { min: e.strike_min, max: e.strike_max, scope: e.scope };
}

export interface LocalVolHeatRow {
  /** Scan time (Act/365F years). */
  time: number;
  /** The row's own strikes (they follow the expiry region of the time). */
  strikes: number[];
  /** Local vol in percent; null at a refused point (the engine returns 0 there). */
  volPct: Array<number | null>;
}

export interface LocalVolHeatmap {
  rows: LocalVolHeatRow[];
  /** Refused points: strike and row index. */
  refused: { strike: number[]; row: number[]; time: number[] };
  /** The engine's smallest local variance (`local_vol_check`), placed on the row whose time is nearest its time. */
  min: { strike: number; row: number; time: number; variance?: number } | null;
  points: number;
}

/**
 * The scanned local-vol grid (`arbitrage.local_vol_grid`, present when the
 * request set `checks.arbitrage_grid`) as heatmap rows, one per scan time in
 * increasing time. Rows have their own strikes, so each row is its own strip.
 * Refused points are blank in the strip and listed apart. Null when the
 * response has no grid.
 */
export function localVolHeatmap(
  rows: LocalVolGridRow[] | undefined,
  check?: { min_local_variance?: number; min_local_variance_time?: number; min_local_variance_strike?: number },
): LocalVolHeatmap | null {
  if (!rows || rows.length === 0) return null;
  const sorted = rows.slice().sort((a, b) => a.time - b.time);
  const out: LocalVolHeatmap = { rows: [], refused: { strike: [], row: [], time: [] }, min: null, points: 0 };
  sorted.forEach((r, ri) => {
    const refused = new Set(r.refused ?? []);
    out.rows.push({
      time: r.time,
      strikes: r.strikes,
      volPct: r.strikes.map((_, i) => (refused.has(i) || r.local_vols[i] === undefined ? null : r.local_vols[i] * 100)),
    });
    for (const i of refused) {
      if (r.strikes[i] === undefined) continue;
      out.refused.strike.push(r.strikes[i]);
      out.refused.row.push(ri);
      out.refused.time.push(r.time);
    }
    out.points += r.strikes.length;
  });
  const mk = check?.min_local_variance_strike;
  const mt = check?.min_local_variance_time;
  if (mk !== undefined && mt !== undefined) {
    let best = 0;
    sorted.forEach((r, i) => {
      if (Math.abs(r.time - mt) < Math.abs(sorted[best].time - mt)) best = i;
    });
    out.min = { strike: mk, row: best, time: mt, variance: check?.min_local_variance };
  }
  return out;
}
