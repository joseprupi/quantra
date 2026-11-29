// Two 2D slices of the calibrated grid next to the 3D surface: the smile at an
// expiry and the term structure at a fixed moneyness K/F. Hovering the surface
// previews both, a click (or a dropdown) locks them; "follow hover" unlocks.
import type { FitQuote } from './types';
import type { SurfaceView } from './surfaceRegions';

/** Moneyness levels K/F of the term-structure dropdown: 0.70 .. 1.30 step 0.05. */
export const MONEYNESS_LEVELS: readonly number[] = Array.from({ length: 13 }, (_, i) => Math.round((0.7 + i * 0.05) * 100) / 100);

export const ATM_MONEYNESS = 1;

/** The level nearest to `m`; null when `m` is not a number. */
export function nearestMoneyness(levels: readonly number[], m: number): number | null {
  if (!Number.isFinite(m) || levels.length === 0) return null;
  let best = levels[0];
  for (const l of levels) if (Math.abs(l - m) < Math.abs(best - m)) best = l;
  return best;
}

/** Linear interpolation of a grid row in strike; null outside the grid strikes or on a missing node. */
export function interpInStrike(strikes: number[], vols: Array<number | null>, k: number): number | null {
  const n = strikes.length;
  if (n === 0 || !Number.isFinite(k) || k < strikes[0] || k > strikes[n - 1]) return null;
  for (let i = 0; i < n; i++) {
    if (k === strikes[i]) {
      const v = vols[i];
      return v === null || v === undefined || !Number.isFinite(v) ? null : v;
    }
    if (i > 0 && k < strikes[i]) {
      const a = vols[i - 1];
      const b = vols[i];
      if (a === null || b === null || a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) return null;
      const w = (k - strikes[i - 1]) / (strikes[i] - strikes[i - 1]);
      return a + w * (b - a);
    }
  }
  return null;
}

export type SliceStatus = 'fitted' | 'extrapolated' | 'unknown';

export interface TermPoint {
  expiry: string;
  time: number;
  /** K = moneyness × forward of the expiry. */
  strike: number;
  /** Decimal vol, grid interpolated in strike; null outside the grid strikes. */
  vol: number | null;
  status: SliceStatus;
}

/**
 * How a term-structure level maps to a strike on each expiry, and back.
 * Equity: moneyness K/F through the forward of the expiry; a swaption cube:
 * the level is the strike axis value itself (a spread from the ATM forward,
 * or a tenor when the surface is expiry × tenor).
 */
export interface LevelMap {
  /** Strike of `level` on `expiry`; undefined when it cannot be placed (no forward). */
  strikeAt(expiry: string, level: number): number | undefined;
  /** The level nearest `strike` on `expiry`; null when unknown. */
  levelAt(expiry: string, strike: number): number | null;
}

/** Moneyness K/F through the forward per expiry (the equity default). */
export function moneynessMap(forwards: Map<string, number>, levels: readonly number[] = MONEYNESS_LEVELS): LevelMap {
  return {
    strikeAt: (expiry, m) => {
      const f = forwards.get(expiry);
      return f === undefined || !Number.isFinite(f) || f <= 0 ? undefined : m * f;
    },
    levelAt: (expiry, k) => {
      const f = forwards.get(expiry);
      return f !== undefined && f > 0 ? nearestMoneyness(levels, k / f) : null;
    },
  };
}

/** The level is the strike axis value (same on every expiry). */
export function directMap(levels: readonly number[]): LevelMap {
  return {
    strikeAt: (_expiry, level) => level,
    levelAt: (_expiry, k) => nearestMoneyness(levels, k),
  };
}

/**
 * The term structure at level `m`: per drawn expiry (unusable ones are
 * already out of the view), the grid interpolated in strike at the level's
 * strike (equity: K = m × F(expiry); expiries without a forward are skipped).
 * Fitted when the strike is inside the strikes quoted on that expiry.
 */
export function termStructure(view: SurfaceView, forwards: Map<string, number>, m: number, map: LevelMap = moneynessMap(forwards)): TermPoint[] {
  const out: TermPoint[] = [];
  view.rows.forEach((row, i) => {
    const k = map.strikeAt(row.expiry, m);
    if (k === undefined || !Number.isFinite(k)) return;
    const vol = interpInStrike(view.strikes, view.all[i], k);
    const range = row.range;
    const status: SliceStatus = !view.hasRegions || range === undefined
      ? 'unknown'
      : range === null || k < range.lo || k > range.hi ? 'extrapolated' : 'fitted';
    out.push({ expiry: row.expiry, time: row.time, strike: k, vol, status });
  });
  return out;
}

/**
 * Fitted / extrapolated series of a slice (y null where not drawn); the
 * extrapolated series keeps the neighbouring fitted point so both join.
 */
export function splitSlice(status: SliceStatus[], ys: Array<number | null>): { fitted: Array<number | null>; extrapolated: Array<number | null> } {
  const fitted = ys.map((y, i) => (status[i] === 'extrapolated' ? null : y));
  const extrapolated = ys.map((y, i) => {
    if (status[i] === 'extrapolated') return y;
    if (status[i] === 'unknown') return null;
    return status[i - 1] === 'extrapolated' || status[i + 1] === 'extrapolated' ? y : null;
  });
  return { fitted, extrapolated };
}

/** Market vols (validate fit) nearest to moneyness `m` on each expiry, within half a level step. */
export function marketTermPoints(
  quotes: FitQuote[] | null | undefined,
  forwards: Map<string, number>,
  times: Map<string, number>,
  m: number,
  tolerance = 0.025,
): Array<{ expiry: string; time: number; strike: number; vol: number }> {
  if (!quotes || quotes.length === 0) return [];
  const best = new Map<string, { d: number; q: FitQuote }>();
  for (const q of quotes) {
    const f = forwards.get(q.expiry);
    if (f === undefined || !(f > 0) || q.market_vol === undefined || !Number.isFinite(q.market_vol)) continue;
    const d = Math.abs(q.strike / f - m);
    if (d > tolerance + 1e-12) continue;
    const cur = best.get(q.expiry);
    if (!cur || d < cur.d) best.set(q.expiry, { d, q });
  }
  const out: Array<{ expiry: string; time: number; strike: number; vol: number }> = [];
  for (const [expiry, { q }] of best) {
    const t = times.get(expiry) ?? q.time;
    if (t === undefined || !Number.isFinite(t)) continue;
    out.push({ expiry, time: t, strike: q.strike, vol: q.market_vol as number });
  }
  return out.sort((a, b) => a.time - b.time);
}

// --- selection: hover previews, click / dropdown locks ------------------------

export interface SliceSelection {
  expiry: string | null;
  moneyness: number;
  /** Locked: hover does not move the slices (until "follow hover"). */
  locked: boolean;
}

export type SliceAction =
  | { type: 'hover'; expiry: string | null; moneyness: number | null }
  | { type: 'click'; expiry: string | null; moneyness: number | null }
  | { type: 'setExpiry'; expiry: string }
  | { type: 'setMoneyness'; moneyness: number }
  | { type: 'follow'; follow: boolean }
  | { type: 'reset'; expiry: string | null }
  /** The pointer left the surface: an unlocked preview ends (expiry back to none); a locked pick stays. */
  | { type: 'clearPreview' };

export const initialSlices = (expiry: string | null): SliceSelection => ({ expiry, moneyness: ATM_MONEYNESS, locked: false });

export function sliceReducer(s: SliceSelection, a: SliceAction): SliceSelection {
  switch (a.type) {
    case 'hover': {
      if (s.locked) return s;
      const expiry = a.expiry ?? s.expiry;
      const moneyness = a.moneyness ?? s.moneyness;
      return expiry === s.expiry && moneyness === s.moneyness ? s : { ...s, expiry, moneyness };
    }
    case 'click':
      return { expiry: a.expiry ?? s.expiry, moneyness: a.moneyness ?? s.moneyness, locked: true };
    case 'setExpiry':
      return { ...s, expiry: a.expiry, locked: true };
    case 'setMoneyness':
      return { ...s, moneyness: a.moneyness, locked: true };
    case 'follow':
      return s.locked === !a.follow ? s : { ...s, locked: !a.follow };
    case 'reset':
      return initialSlices(a.expiry);
    case 'clearPreview':
      return s.locked || s.expiry === null ? s : { ...s, expiry: null };
    default:
      return s;
  }
}

/** Hovered / clicked surface point → nearest expiry (by time) and nearest moneyness level (strike / that expiry's forward). */
export function pointToSelection(
  rows: Array<{ expiry: string; time: number }>,
  forwards: Map<string, number>,
  point: { strike: number | null; time: number },
  levels: readonly number[] = MONEYNESS_LEVELS,
  map: LevelMap = moneynessMap(forwards, levels),
): { expiry: string | null; moneyness: number | null } {
  let expiry: string | null = null;
  let dist = Infinity;
  for (const r of rows) {
    const d = Math.abs(r.time - point.time);
    if (d < dist) {
      dist = d;
      expiry = r.expiry;
    }
  }
  const moneyness = point.strike !== null && expiry ? map.levelAt(expiry, point.strike) : null;
  return { expiry, moneyness };
}

/** Strike and time of the first point of a plotly hover / click event. */
export function eventPoint(event: unknown): { strike: number | null; time: number } | null {
  const p = (event as { points?: Array<{ x?: unknown; y?: unknown }> } | null)?.points?.[0];
  if (!p || typeof p.y !== 'number' || !Number.isFinite(p.y)) return null;
  return { strike: typeof p.x === 'number' && Number.isFinite(p.x) ? p.x : null, time: p.y };
}

export const fmtMoneyness = (m: number) => m.toFixed(2);

/** The selection's initial level (ATM unless given). */
export const initialSlicesAt = (expiry: string | null, level: number): SliceSelection => ({ expiry, moneyness: level, locked: false });

// --- highlighted lines on the 3D surface (Calibrate slices and Sheet lab) -----

/** A line on the 3D surface: x strikes, y times, z decimal vols (null = not drawn). */
export interface SliceLine {
  x: number[];
  y: number[];
  z: Array<number | null>;
}

/** The surface row of `expiry` as a line (the fitted part only when `hide`); null when the row is not drawn. */
export function expiryLine(view: SurfaceView, expiry: string | null | undefined, hide: boolean): SliceLine | null {
  const i = expiry ? view.rows.findIndex((r) => r.expiry === expiry) : -1;
  if (i < 0) return null;
  return { x: view.strikes, y: view.strikes.map(() => view.rows[i].time), z: hide ? view.fitted[i] : view.all[i] };
}

/** Index of the grid strike nearest `k` (-1: no strikes or `k` not a number). */
export function nearestStrikeIndex(strikes: number[], k: number): number {
  if (!Number.isFinite(k)) return -1;
  let best = -1;
  for (let j = 0; j < strikes.length; j++) if (best < 0 || Math.abs(strikes[j] - k) < Math.abs(strikes[best] - k)) best = j;
  return best;
}

/** The surface column at the grid strike nearest `k`, across the drawn expiries; null when nothing is drawn. */
export function strikeLine(view: SurfaceView, k: number | null | undefined, hide: boolean): SliceLine | null {
  if (k === null || k === undefined) return null;
  const j = nearestStrikeIndex(view.strikes, k);
  if (j < 0 || view.rows.length === 0) return null;
  const z = view.rows.map((_, i) => (hide ? view.fitted[i][j] : view.all[i][j]));
  if (z.every((v) => v === null || !Number.isFinite(v))) return null;
  return { x: view.rows.map(() => view.strikes[j]), y: view.rows.map((r) => r.time), z };
}
