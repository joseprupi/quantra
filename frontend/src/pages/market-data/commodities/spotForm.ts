// The spot price form: a spot assessment with forward prices by date, past
// fixings, and how the points are read between and beyond the dates. A point
// without a price is built from the average quotes (engine 0.17
// commodities.3 "spot price builds"); the rule picks a solution when the
// quotes leave points open.
import { spotBasisOf, type SpotAverageQuote4, type SpotBasis, type SpotPriceBody4 } from '../../../lib/api/commodities';
import type { AverageQuote, CommodityCurveReport, ReportPoint4, SpotBuildReport, SpotBuildResponse, SpotFixing, SpotPriceResponse } from '../../../lib/api/commodities';
import { averageFromApi, averageToApi, isDate, isVersusBase, parsePriceText, periodDates, type AverageRow } from './curveForm';

export type SpotInterpolation = 'Linear' | 'BackwardFlat' | 'ForwardFlat';

export interface SpotPriceForm {
  id?: string;
  name: string;
  currency: string;
  unit: string;
  as_of_date: string;
  pricingCalendar: string;
  holidays: string[];
  interpolation: SpotInterpolation;
  extrapolateFlat: boolean;
  /** A point with `price: null` is to be built. */
  points: Array<{ date: string; price: number | null }>;
  fixings: Array<{ date: string; value: number | null }>;
  /** Average-price quotes on the spot (nearby / roll do not apply and are never sent). */
  averages: AverageRow[];
  rule: '' | 'Flat' | 'Smooth';
  /** Priced as another stored spot price (its base) plus basis quotes by date (engine 0.17.0-commodities.4). */
  basis: SpotBasisForm;
  /** The stored row had a basis: turning it off sends `basis: null`. */
  hadBasis?: boolean;
}

export interface SpotBasisForm {
  enabled: boolean;
  /** A stored spot price (the base). */
  baseSpotId: string;
  /** On dates of this spot's points: the point's price = base (read on that date) + value. */
  quotes: Array<{ date: string; value: number | null }>;
}

export const blankSpotBasis = (): SpotBasisForm => ({ enabled: false, baseSpotId: '', quotes: [] });

export function spotBasisFormFromApi(b: SpotBasis | null): SpotBasisForm {
  if (!b) return blankSpotBasis();
  return { enabled: true, baseSpotId: b.base_commodity_spot_price_id, quotes: b.quotes.map(q => ({ date: q.date, value: q.value })) };
}

export function spotBasisToApi(b: SpotBasisForm): SpotBasis {
  return { base_commodity_spot_price_id: b.baseSpotId, quotes: b.quotes.map(q => ({ date: q.date, value: q.value as number })) };
}

export function blankSpotForm(asOf: string): SpotPriceForm {
  return {
    name: '',
    currency: 'USD',
    unit: '',
    as_of_date: asOf,
    pricingCalendar: 'WeekendsOnly',
    holidays: [],
    interpolation: 'Linear',
    extrapolateFlat: false,
    points: [],
    fixings: [],
    averages: [],
    rule: '',
    basis: blankSpotBasis(),
  };
}

export function spotFormFromApi(row: SpotPriceResponse): SpotPriceForm {
  return {
    id: row.id,
    name: row.name,
    currency: row.currency,
    unit: row.unit ?? '',
    as_of_date: row.as_of_date,
    pricingCalendar: row.pricing_calendar,
    holidays: [...(row.pricing_holidays ?? [])],
    interpolation: (row.interpolation as SpotInterpolation) || 'Linear',
    extrapolateFlat: row.extrapolate_flat,
    points: row.points.map(p => ({ date: p.date, price: typeof p.price === 'number' ? p.price : null })),
    fixings: (row.fixings ?? []).map(f => ({ date: f.date, value: f.value })),
    averages: (row.average_quotes ?? []).map(q => averageFromApi({ ...q, nearby: 1, roll_days_before_expiry: 0 } as AverageQuote)),
    rule: row.rule ?? '',
    basis: spotBasisFormFromApi(spotBasisOf(row)),
    ...(spotBasisOf(row) ? { hadBasis: true } : {}),
  };
}

/** An average-quote row of a spot → the API quote (no `nearby` / roll: a spot has no months). */
export function spotAverageToApi(row: AverageRow, basis = false): SpotAverageQuote4 {
  // Spot quotes are typed only (no `quote_id` link); the blocker requires the price.
  // A spread quote on a basis spot sends `versus_base` (no base nearby / roll on a spot).
  const { nearby: _n, roll_days_before_expiry: _r, quote_id: _q, price, versus_base, base_nearby: _bn, base_roll_days_before_expiry: _br, ...rest } = averageToApi(row, basis ? 'spot' : null);
  return { ...rest, price: price as number, ...(versus_base ? { versus_base: true } : {}) };
}

export function spotBodyFromForm(f: SpotPriceForm): SpotPriceBody4 {
  const body: SpotPriceBody4 = {
    name: f.name.trim(),
    currency: f.currency.trim(),
    unit: f.unit.trim() || null,
    as_of_date: f.as_of_date,
    pricing_calendar: f.pricingCalendar,
    pricing_holidays: f.holidays,
    interpolation: f.interpolation,
    extrapolate_flat: f.extrapolateFlat,
    points: f.points.map(p => (p.price === null ? { date: p.date } : { date: p.date, price: p.price })),
    fixings: f.fixings.map(x => ({ date: x.date, value: x.value as number })) as SpotFixing[],
  };
  // Build inputs only when there are any: a plain spot keeps its old body.
  if (f.averages.length) body.average_quotes = f.averages.map(a => spotAverageToApi(a, !!f.basis?.enabled));
  if (f.rule) body.rule = f.rule;
  if (f.basis?.enabled) body.basis = spotBasisToApi(f.basis);
  else if (f.hadBasis) body.basis = null;
  return body;
}

/** True when the spot has something to build (a point without a price, an average quote, or a basis). */
export const spotNeedsBuild = (f: SpotPriceForm): boolean => f.averages.length > 0 || f.points.some(p => p.price === null) || !!f.basis?.enabled;

/** Dates with both a point price and a basis quote (the engine refuses them: `BasisAndPrice`). */
export function spotBasisClashes(f: SpotPriceForm): string[] {
  if (!f.basis?.enabled) return [];
  const priced = new Set(f.points.filter(p => p.price !== null).map(p => p.date));
  return f.basis.quotes.filter(q => priced.has(q.date)).map(q => q.date);
}

export function spotBlocker(f: SpotPriceForm): string | null {
  if (!f.currency.trim()) return 'Enter the currency.';
  if (!isDate(f.as_of_date)) return 'Enter the as-of date.';
  if (!f.pricingCalendar) return 'Choose the pricing calendar.';
  if (f.points.length === 0) return 'Add at least one forward point.';
  const bad = f.points.findIndex(p => !isDate(p.date));
  if (bad >= 0) return `Point ${bad + 1}: enter the date (leave the price empty to have it built).`;
  const seen = new Set<string>();
  const dup = f.points.findIndex(p => (seen.has(p.date) ? true : (seen.add(p.date), false)));
  if (dup >= 0) return `Point ${dup + 1}: ${f.points[dup].date} is listed twice.`;
  const badAvg = f.averages.findIndex(a => a.price === null || !isDate(periodDates(a).start) || !isDate(periodDates(a).end));
  if (badAvg >= 0) return `Average quote ${badAvg + 1}: enter the period and the price.`;
  const badFix = f.fixings.findIndex(x => !isDate(x.date) || x.value === null);
  if (badFix >= 0) return `Fixing ${badFix + 1}: enter the date and the value.`;
  const orphanSpread = f.averages.findIndex(a => isVersusBase(a) && !f.basis?.enabled);
  if (orphanSpread >= 0) return `Average quote ${orphanSpread + 1} is a spread to the base: price the spot as a basis, or untick "versus base".`;
  const b = f.basis;
  if (b?.enabled) {
    if (!b.baseSpotId) return 'Basis: choose the base spot price.';
    if (f.id && b.baseSpotId === f.id) return 'Basis: a spot price cannot be its own base.';
    const dates = new Set(f.points.map(p => p.date));
    const badQ = b.quotes.findIndex(q => !isDate(q.date) || q.value === null);
    if (badQ >= 0) return `Basis quote ${badQ + 1}: choose the date and enter the basis.`;
    const off = b.quotes.findIndex(q => !dates.has(q.date));
    if (off >= 0) return `Basis quote ${off + 1}: ${b.quotes[off].date} is not one of the points; a basis is quoted on a point's date.`;
    const seenQ = new Set<string>();
    const dupQ = b.quotes.findIndex(q => (seenQ.has(q.date) ? true : (seenQ.add(q.date), false)));
    if (dupQ >= 0) return `Basis quote ${dupQ + 1}: ${b.quotes[dupQ].date} has two basis quotes.`;
  }
  return null;
}

/**
 * Paste of `date, price` lines (tab, semicolon or comma separated). With
 * `allowEmpty`, a line with a date and no value (or an empty value) is a
 * point to be built (`value: null`).
 */
export function parseDatedPaste(text: string, allowEmpty?: false): { rows: Array<{ date: string; value: number }>; skipped: number[] };
export function parseDatedPaste(text: string, allowEmpty: true): { rows: Array<{ date: string; value: number | null }>; skipped: number[] };
export function parseDatedPaste(text: string, allowEmpty = false): { rows: Array<{ date: string; value: number | null }>; skipped: number[] } {
  const rows: Array<{ date: string; value: number | null }> = [];
  const skipped: number[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const tabbed = line.includes('\t');
    const cells = (tabbed ? raw.trim().split('\t') : line.includes(';') ? line.split(';') : line.split(',')).map(c => c.trim());
    if (allowEmpty && cells.length === 1 && isDate(cells[0])) {
      rows.push({ date: cells[0], value: null });
      return;
    }
    const value = cells.length === 2 ? parsePriceText(cells[1], tabbed) : undefined;
    if (cells.length !== 2 || !isDate(cells[0]) || value === undefined || (value === null && !allowEmpty)) {
      skipped.push(i + 1);
      return;
    }
    rows.push({ date: cells[0], value });
  });
  return { rows, skipped };
}

/** Merge dated values by date (same date = replaced), sorted. */
export function mergeDated<T extends { date: string }>(existing: T[], incoming: T[]): T[] {
  const map = new Map(existing.map(e => [e.date, e]));
  for (const x of incoming) map.set(x.date, x);
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * The forward price at `date` as the engine reads the points (drawn on the
 * chart only, never sent): Linear between neighbours, BackwardFlat = the next
 * point, ForwardFlat = the previous point; beyond the points the nearest one
 * when extrapolation is flat, else nothing.
 */
export function readSpot(points: Array<{ t: number; price: number }>, t: number, interpolation: SpotInterpolation, flat: boolean): number | null {
  if (points.length === 0) return null;
  const first = points[0];
  const last = points[points.length - 1];
  if (t < first.t) return flat ? first.price : null;
  if (t > last.t) return flat ? last.price : null;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    if (t === a.t) return a.price;
    if (t > a.t && t < b.t) {
      if (interpolation === 'BackwardFlat') return b.price;
      if (interpolation === 'ForwardFlat') return a.price;
      return a.price + ((b.price - a.price) * (t - a.t)) / (b.t - a.t);
    }
  }
  return last.price;
}

/**
 * "Use built points": every point of the draft takes the built price of the
 * same date (the build returns the request's points, in date order). The
 * average quotes and the rule are kept: rebuilt on the priced points they
 * reprice as redundant. Points the build did not return are left as they are.
 */
export function withBuiltPoints(form: SpotPriceForm, result: Pick<SpotBuildResponse, 'spot' | 'report'>): { form: SpotPriceForm; filled: number } {
  const built = new Map<string, number>();
  for (const p of result.report.points ?? []) built.set(p.date, p.price);
  for (const p of result.spot?.points ?? []) if (!built.has(p.date) && typeof p.price === 'number') built.set(p.date, p.price);
  let filled = 0;
  const points = form.points.map(p => {
    const v = built.get(p.date);
    if (v === undefined || !Number.isFinite(v)) return p;
    if (p.price === null) filled += 1;
    return { ...p, price: v };
  });
  return { form: { ...form, points }, filled };
}

/**
 * The spot report in the shape of a curve report (points as "months" named by
 * date, sensitivities to a point price as `month` = its date), so the report
 * panel and the sensitivity heatmap serve both builds.
 */
export function spotReportAsCurveReport(report: SpotBuildReport): CommodityCurveReport {
  return {
    status: report.status,
    rule: report.rule ?? null,
    unknowns: report.unknowns,
    equations: report.equations,
    rank: report.rank,
    max_repricing_difference: report.max_repricing_difference,
    max_sensitivity: report.max_sensitivity ?? null,
    months: (report.points ?? []).map(p => ({
      month: p.date,
      price: p.price,
      source: p.source,
      // A basis spot's point (engine .4): its base price and basis.
      ...(typeof (p as ReportPoint4).base_price === 'number' ? { base_price: (p as ReportPoint4).base_price, basis: (p as ReportPoint4).basis ?? null } : {}),
      sensitivities: p.sensitivities
        ? p.sensitivities.map(s => {
            // Points are named by date; the curve fields of a base's inputs (engine .4) pass through.
            const { date, month: _m, ...rest } = s;
            return { ...rest, ...(date ? { month: date } : {}) };
          })
        : null,
    })),
    average_quotes: (report.average_quotes ?? []).map(q => ({
      repriced: q.repriced,
      difference: q.difference,
      status: q.status,
      weights: q.weights ? q.weights.map(w => ({ month: w.date, weight: w.weight })) : null,
      constant: q.constant ?? null,
    })),
  } as CommodityCurveReport;
}
