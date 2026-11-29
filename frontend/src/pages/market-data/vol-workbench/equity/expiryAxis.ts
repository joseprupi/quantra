/**
 * Expiry axes of the equity-vol charts: expiries sit on a numeric time axis
 * (years, so the spacing is true) with at most a handful of tick labels at
 * calendar boundaries (monthly / quarterly / yearly by range), short labels
 * on the axis ("Jan 27") and the full date in the hover. Pure functions.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Most tick labels an expiry axis gets. */
export const MAX_EXPIRY_TICKS = 8;

const DAY_MS = 86_400_000;

/** "2026-11-20" → UTC milliseconds (NaN when not a date). */
export function parseIsoDate(d: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

const two = (n: number) => String(n % 100).padStart(2, '0');

/** "2026-11-20" → "20 Nov 26" (the label of a single expiry). */
export function shortDate(d: string): string {
  const t = parseIsoDate(d);
  if (!Number.isFinite(t)) return d;
  const x = new Date(t);
  return `${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]} ${two(x.getUTCFullYear())}`;
}

/** "2026-11-20" → "20 Nov 2026" (hover). */
export function longDate(d: string): string {
  const t = parseIsoDate(d);
  if (!Number.isFinite(t)) return d;
  const x = new Date(t);
  return `${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]} ${x.getUTCFullYear()}`;
}

/** A month boundary label: "Jan 27". */
function monthLabel(ms: number): string {
  const x = new Date(ms);
  return `${MONTHS[x.getUTCMonth()]} ${two(x.getUTCFullYear())}`;
}

const isoOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface DatedPoint {
  expiry: string;
  /** Year fraction from the engine (absent: derived from the dates). */
  time?: number;
}

/**
 * A date → time map from the points the engine dated: piecewise linear
 * between them, Act/365 slope outside; with no engine time at all, Act/365
 * from `asOf` (or from the first date when no as-of either).
 */
export function dateToTime(points: DatedPoint[], asOf?: string): (date: string) => number {
  const known = points
    .map((p) => ({ ms: parseIsoDate(p.expiry), t: p.time }))
    .filter((p): p is { ms: number; t: number } => Number.isFinite(p.ms) && typeof p.t === 'number' && Number.isFinite(p.t))
    .sort((a, b) => a.ms - b.ms);
  const dedup: typeof known = [];
  for (const k of known) if (dedup.length === 0 || dedup[dedup.length - 1].ms !== k.ms) dedup.push(k);
  if (dedup.length === 0) {
    const origins = [asOf, ...points.map((p) => p.expiry)].map((d) => (d ? parseIsoDate(d) : NaN)).filter(Number.isFinite);
    const origin = asOf && Number.isFinite(parseIsoDate(asOf)) ? parseIsoDate(asOf) : Math.min(...origins);
    return (date) => (parseIsoDate(date) - origin) / DAY_MS / 365;
  }
  return (date) => {
    const ms = parseIsoDate(date);
    if (!Number.isFinite(ms)) return NaN;
    if (ms <= dedup[0].ms || dedup.length === 1) {
      const ref = ms <= dedup[0].ms ? dedup[0] : dedup[dedup.length - 1];
      return ref.t + (ms - ref.ms) / DAY_MS / 365;
    }
    const last = dedup[dedup.length - 1];
    if (ms >= last.ms) return last.t + (ms - last.ms) / DAY_MS / 365;
    for (let i = 1; i < dedup.length; i++) {
      const a = dedup[i - 1];
      const b = dedup[i];
      if (ms <= b.ms) return a.t + ((b.t - a.t) * (ms - a.ms)) / (b.ms - a.ms);
    }
    return last.t;
  };
}

/** Times of `labels` (engine time when given for that expiry, else from the dates). */
export function expiryTimes(labels: string[], points: DatedPoint[], asOf?: string): number[] {
  const byExpiry = new Map(points.filter((p) => typeof p.time === 'number').map((p) => [p.expiry, p.time as number]));
  const f = dateToTime(points, asOf);
  return labels.map((l, i) => byExpiry.get(l) ?? (Number.isFinite(f(l)) ? f(l) : i));
}

export interface ExpiryTicks {
  /** Tick positions on the numeric axis (years). */
  tickvals: number[];
  /** Same ticks as ISO dates (for plotly date axes). */
  dates: string[];
  ticktext: string[];
  /** 'months:N' (calendar boundaries every N months) or 'expiries' (thinned expiry dates). */
  rule: string;
}

const MONTH_STEPS = [1, 2, 3, 6, 12, 24, 60, 120];

/**
 * At most `max` ticks for an expiry axis: the smallest step among 1, 2, 3, 6,
 * 12, ... months whose calendar boundaries (1st of the month, multiples of the
 * step from January) inside the expiry range number ≤ max and ≥ 2; when the
 * range is too short for two boundaries, the expiries themselves, thinned.
 */
export function expiryTicks(points: DatedPoint[], opts: { max?: number; asOf?: string } = {}): ExpiryTicks {
  const max = Math.max(2, opts.max ?? MAX_EXPIRY_TICKS);
  const dates = Array.from(new Set(points.map((p) => p.expiry))).filter((d) => Number.isFinite(parseIsoDate(d))).sort();
  if (dates.length === 0) return { tickvals: [], dates: [], ticktext: [], rule: 'none' };
  const toTime = dateToTime(points, opts.asOf);
  const lo = parseIsoDate(dates[0]);
  const hi = parseIsoDate(dates[dates.length - 1]);
  const first = new Date(lo);
  for (const step of MONTH_STEPS) {
    const ticks: number[] = [];
    // Month index (years * 12 + month) of the first boundary on or after lo, on the step grid.
    let mi = first.getUTCFullYear() * 12 + first.getUTCMonth() + (first.getUTCDate() > 1 ? 1 : 0);
    mi = Math.ceil(mi / step) * step;
    for (;; mi += step) {
      const ms = Date.UTC(Math.floor(mi / 12), mi % 12, 1);
      if (ms > hi) break;
      ticks.push(ms);
      if (ticks.length > max) break;
    }
    if (ticks.length >= 2 && ticks.length <= max) {
      const iso = ticks.map(isoOf);
      return { tickvals: iso.map(toTime), dates: iso, ticktext: ticks.map(monthLabel), rule: `months:${step}` };
    }
    if (ticks.length < 2) break; // larger steps only give fewer
  }
  // Short range: the expiries themselves, every k-th (always the first and the last).
  const k = Math.ceil(dates.length / max);
  const picked = dates.filter((_, i) => i % k === 0);
  if (picked.length < max && picked[picked.length - 1] !== dates[dates.length - 1] && dates.length > 1) picked.push(dates[dates.length - 1]);
  while (picked.length > max) picked.splice(picked.length - 2, 1);
  return { tickvals: picked.map(toTime), dates: picked, ticktext: picked.map(shortDate), rule: 'expiries' };
}
