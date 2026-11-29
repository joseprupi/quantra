/**
 * Result mapping for the equity-vol panels: engine responses → table rows and
 * chart series. Pure reshaping only (grouping, sorting, pivoting, counting):
 * every number shown is one the engine returned.
 */
import type {
  ArbitrageValidation,
  BandCell,
  CalibrateResult,
  FitQuote,
  ForwardExpiry,
  OptionQuoteSheet,
  SimulationQuote,
  UnderlyingItem,
  VolSurfaceSpecOut,
} from './types';

// --- quotes ---------------------------------------------------------------------

export interface SheetSummary {
  lines: number;
  expiries: string[];
  strikeMin: number | null;
  strikeMax: number | null;
  /** Lines with both sides two-way quoted (bid and ask present). */
  twoSided: number;
}

export function summarizeSheet(sheet: OptionQuoteSheet): SheetSummary {
  const expiries = Array.from(new Set(sheet.quotes.map((q) => q.expiry))).sort();
  let strikeMin: number | null = null;
  let strikeMax: number | null = null;
  let twoSided = 0;
  for (const q of sheet.quotes) {
    if (strikeMin === null || q.strike < strikeMin) strikeMin = q.strike;
    if (strikeMax === null || q.strike > strikeMax) strikeMax = q.strike;
    if (
      q.call_bid !== undefined && q.call_ask !== undefined &&
      q.put_bid !== undefined && q.put_ask !== undefined
    ) {
      twoSided += 1;
    }
  }
  return { lines: sheet.quotes.length, expiries, strikeMin, strikeMax, twoSided };
}

/** Per expiry: line count and strike range (the quote-sheet overview). */
export function expiryOverview(sheet: OptionQuoteSheet): Array<{ expiry: string; lines: number; strikeMin: number; strikeMax: number }> {
  const by = new Map<string, { lines: number; strikeMin: number; strikeMax: number }>();
  for (const q of sheet.quotes) {
    const cur = by.get(q.expiry);
    if (!cur) by.set(q.expiry, { lines: 1, strikeMin: q.strike, strikeMax: q.strike });
    else {
      cur.lines += 1;
      cur.strikeMin = Math.min(cur.strikeMin, q.strike);
      cur.strikeMax = Math.max(cur.strikeMax, q.strike);
    }
  }
  return Array.from(by.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([expiry, v]) => ({ expiry, ...v }));
}

export interface QuoteTableFilter {
  expiry?: string;
  strikeMin?: number;
  strikeMax?: number;
}

export function filterQuoteLines(sheet: OptionQuoteSheet, f: QuoteTableFilter) {
  return sheet.quotes.filter((q) =>
    (!f.expiry || q.expiry === f.expiry) &&
    (f.strikeMin === undefined || !Number.isFinite(f.strikeMin) || q.strike >= f.strikeMin) &&
    (f.strikeMax === undefined || !Number.isFinite(f.strikeMax) || q.strike <= f.strikeMax),
  );
}

/** Root options of an underlying on a date (for the pickers). */
export function rootsFor(items: UnderlyingItem[], underlying: string, quoteDate: string) {
  const item = items.find((i) => i.underlying === underlying);
  return item?.quote_dates.find((d) => d.quote_date === quoteDate)?.roots ?? [];
}

// --- forwards ---------------------------------------------------------------------

/** Dropped lines of an expiry grouped by reason (reason → count), largest first. */
export function droppedByReason(e: ForwardExpiry): Array<{ reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const d of e.dropped ?? []) counts.set(d.reason, (counts.get(d.reason) ?? 0) + 1);
  return Array.from(counts.entries())
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

export function forwardsCounts(expiries: ForwardExpiry[]) {
  const usable = expiries.filter((e) => e.usable).length;
  return { usable, unusable: expiries.length - usable, total: expiries.length };
}

// --- calibrate --------------------------------------------------------------------

export interface SmileSeries {
  expiry: string;
  strikes: number[];
  vols: number[];
}

/**
 * The returned grid (`vol_surface_spec`, a BlackVolSpec SmileCube3D) as one
 * smile per expiry: row i of `surface_vols` (row-major by expiry then strike)
 * against `payload.strikes`. Labels are the response's `grid_expiries` dates.
 */
export function gridSmiles(result: CalibrateResult): SmileSeries[] {
  const spec = result.vol_surface_spec;
  if (!spec || spec.payload_type !== 'BlackVolSpec') return [];
  const payload = spec.payload as { strikes?: number[]; surface_vols?: { n_rows: number; n_cols: number; values: number[] } };
  const strikes = payload.strikes ?? result.grid_strikes ?? [];
  const sv = payload.surface_vols;
  if (!sv || sv.n_cols !== strikes.length || sv.values.length !== sv.n_rows * sv.n_cols) return [];
  const labels = result.grid_expiries ?? [];
  const out: SmileSeries[] = [];
  for (let i = 0; i < sv.n_rows; i++) {
    out.push({
      expiry: labels[i] ?? `#${i + 1}`,
      strikes,
      vols: sv.values.slice(i * sv.n_cols, (i + 1) * sv.n_cols),
    });
  }
  return out;
}

/** Surface grid for the 3D view: x = strikes, y = expiry index, z[i][k] = vol. */
export function gridSurface(result: CalibrateResult): { strikes: number[]; expiries: string[]; z: number[][] } | null {
  const smiles = gridSmiles(result);
  if (smiles.length === 0) return null;
  return { strikes: smiles[0].strikes, expiries: smiles.map((s) => s.expiry), z: smiles.map((s) => s.vols) };
}

export interface ReturnedPayload {
  key: 'vol_surface_spec' | 'vol_surface_spec_svi' | 'vol_surface_spec_ssvi';
  label: string;
  spec: VolSurfaceSpecOut;
  /** The calibration's own local-vol flag for this payload (absent = not reported). */
  arbitrageFree?: boolean;
}

/** The payloads a calibration returned, with the calibration's own pass/fail per payload. */
export function returnedPayloads(result: CalibrateResult): ReturnedPayload[] {
  const out: ReturnedPayload[] = [];
  if (result.vol_surface_spec) {
    out.push({ key: 'vol_surface_spec', label: 'Grid (BlackVolSpec)', spec: result.vol_surface_spec, arbitrageFree: result.arbitrage_free });
  }
  if (result.vol_surface_spec_svi) {
    out.push({ key: 'vol_surface_spec_svi', label: 'SVI slices (SviVolSpec)', spec: result.vol_surface_spec_svi, arbitrageFree: result.arbitrage_free_svi });
  }
  if (result.vol_surface_spec_ssvi) {
    out.push({ key: 'vol_surface_spec_ssvi', label: 'eSSVI slices (SsviVolSpec)', spec: result.vol_surface_spec_ssvi, arbitrageFree: result.arbitrage_free_ssvi });
  }
  return out;
}

// --- validate ---------------------------------------------------------------------

function edgeLabel(min: number | undefined, max: number | undefined, unit = ''): string {
  if (min === undefined && max !== undefined) return `< ${max}${unit}`;
  if (min !== undefined && max === undefined) return `≥ ${min}${unit}`;
  if (min !== undefined && max !== undefined) return `${min}–${max}${unit}`;
  return 'all';
}

export interface BandTable {
  /** Column headers (moneyness bands K / F), low to high. */
  columns: Array<{ key: string; label: string }>;
  /** Rows (maturity buckets in years), short to long. */
  rows: Array<{ key: string; label: string; cells: Record<string, BandCell | undefined> }>;
}

const bandKey = (lo: number | undefined, hi: number | undefined) => `${lo ?? '-inf'}|${hi ?? 'inf'}`;
const sortLo = (lo: number | undefined) => (lo === undefined ? -Infinity : lo);

/** Pivot the engine's band × bucket list into a table (empty cells absent). */
export function pivotBands(bands: BandCell[] | undefined): BandTable {
  const cols = new Map<string, { lo?: number; hi?: number }>();
  const rows = new Map<string, { lo?: number; hi?: number; cells: Record<string, BandCell> }>();
  for (const b of bands ?? []) {
    const ck = bandKey(b.moneyness_min, b.moneyness_max);
    const rk = bandKey(b.time_min, b.time_max);
    if (!cols.has(ck)) cols.set(ck, { lo: b.moneyness_min, hi: b.moneyness_max });
    if (!rows.has(rk)) rows.set(rk, { lo: b.time_min, hi: b.time_max, cells: {} });
    rows.get(rk)!.cells[ck] = b;
  }
  const columns = Array.from(cols.entries())
    .sort(([, a], [, b]) => sortLo(a.lo) - sortLo(b.lo))
    .map(([key, v]) => ({ key, label: edgeLabel(v.lo, v.hi) }));
  const rowList = Array.from(rows.entries())
    .sort(([, a], [, b]) => sortLo(a.lo) - sortLo(b.lo))
    .map(([key, v]) => ({ key, label: edgeLabel(v.lo, v.hi, 'y'), cells: v.cells }));
  return { columns, rows: rowList };
}

export interface ValidationSmile {
  expiry: string;
  points: Array<{
    strike: number;
    marketVol?: number;
    modelVol?: number;
    inside: boolean;
    mcVol?: number;
    withinNoise?: boolean;
  }>;
}

/**
 * Fit quotes (and, when present, the Monte Carlo repricing of the same quotes)
 * grouped by expiry and sorted by strike: the smile chart's series. A quote is
 * a miss when it is not inside the bid/ask (fit) or not within the MC noise.
 */
export function validationSmiles(fitQuotes: FitQuote[] | undefined, mcQuotes?: SimulationQuote[]): ValidationSmile[] {
  const mcKey = (q: { expiry: string; strike: number; option_type?: string }) => `${q.expiry}|${q.strike}|${q.option_type ?? ''}`;
  const mc = new Map<string, SimulationQuote>();
  for (const q of mcQuotes ?? []) mc.set(mcKey(q), q);
  const by = new Map<string, ValidationSmile['points']>();
  const source = fitQuotes && fitQuotes.length > 0 ? fitQuotes : (mcQuotes ?? []);
  for (const q of source) {
    const m = mc.get(mcKey(q));
    const list = by.get(q.expiry) ?? [];
    list.push({
      strike: q.strike,
      marketVol: q.market_vol,
      modelVol: q.model_vol,
      inside: q.inside_spread !== false,
      ...(m ? { mcVol: m.mc_vol, withinNoise: m.within_noise } : {}),
    });
    by.set(q.expiry, list);
  }
  return Array.from(by.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([expiry, points]) => ({ expiry, points: points.sort((a, b) => a.strike - b.strike) }));
}

/** Fit quotes outside the bid/ask, largest absolute vol error first. */
export function fitMisses(quotes: FitQuote[] | undefined): FitQuote[] {
  return (quotes ?? [])
    .filter((q) => q.inside_spread === false)
    .sort((a, b) => Math.abs(b.vol_error ?? 0) - Math.abs(a.vol_error ?? 0));
}

/** MC quotes outside the noise band, largest absolute price error first. */
export function simulationMisses(quotes: SimulationQuote[] | undefined): SimulationQuote[] {
  return (quotes ?? [])
    .filter((q) => q.within_noise === false)
    .sort((a, b) => Math.abs(b.price_error ?? 0) - Math.abs(a.price_error ?? 0));
}

export interface ArbitragePoint {
  kind: 'refusal' | 'min_local_variance' | 'butterfly' | 'calendar' | 'violation';
  text: string;
  /** Where the point sits on the surface, when the engine gives it. */
  strike?: number;
  time?: number;
  expiry?: string;
}

const NUM = '([-+]?[0-9]*\\.?[0-9]+(?:[eE][-+]?[0-9]+)?)';

/**
 * Read the strike / time of QuantLib's refusal message ("negative local vol^2
 * at strike 9068.7 and time 0.0711 ..." / "decreasing variance at strike X
 * between time t1 and time t2"). Returns what it can read; the text is kept
 * verbatim anyway.
 */
export function parseRefusal(message: string): { strike?: number; time?: number } {
  const s = message.match(new RegExp(`strike\\s*~?\\s*${NUM}`, 'i'));
  const t = message.match(new RegExp(`(?:time|\\bt)\\s*=?\\s*${NUM}`, 'i'));
  const out: { strike?: number; time?: number } = {};
  if (s) out.strike = Number(s[1]);
  if (t) out.time = Number(t[1]);
  return out;
}

/** Everything the arbitrage check flags, with a location when the engine gives one. */
export function arbitragePoints(arb: ArbitrageValidation | undefined): ArbitragePoint[] {
  if (!arb) return [];
  const out: ArbitragePoint[] = [];
  const lv = arb.local_vol_check;
  if (lv?.first_refusal) {
    out.push({ kind: 'refusal', text: `${lv.refused ?? '?'} of ${lv.points ?? '?'} scan points refused; first: ${lv.first_refusal}`, ...parseRefusal(lv.first_refusal) });
  }
  if (lv && lv.min_local_variance !== undefined && lv.min_local_variance < 0) {
    out.push({
      kind: 'min_local_variance',
      text: `smallest local variance ${lv.min_local_variance}`,
      strike: lv.min_local_variance_strike,
      time: lv.min_local_variance_time,
    });
  }
  for (const s of arb.svi_slices ?? []) {
    if (s.butterfly_min_g !== undefined && s.butterfly_min_g < 0) {
      out.push({ kind: 'butterfly', expiry: s.expiry, time: s.time, text: `butterfly g ${s.butterfly_min_g} at k = ln(K/F) ${s.butterfly_min_g_k ?? '?'} (${s.expiry})` });
    }
    if (s.calendar_min_dw !== undefined && s.calendar_min_dw < 0) {
      out.push({ kind: 'calendar', expiry: s.expiry, time: s.time, text: `total variance decreases by ${s.calendar_min_dw} at k ${s.calendar_min_dw_k ?? '?'} into ${s.expiry}` });
    }
  }
  for (const v of [...(arb.violations ?? []), ...(arb.ssvi_check?.violations ?? [])]) {
    if (!out.some((p) => p.kind === 'violation' && p.text === v)) out.push({ kind: 'violation', text: v });
  }
  return out;
}

/** "pass" / "warn" / "fail" from the engine's verdict sentence (its first word). */
export function verdictTone(verdict: string | undefined): 'pass' | 'warn' | 'fail' | 'unknown' {
  const w = (verdict ?? '').trim().split(/[\s:]/)[0]?.toLowerCase();
  return w === 'pass' || w === 'warn' || w === 'fail' ? w : 'unknown';
}
