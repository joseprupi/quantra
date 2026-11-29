// The commodity curve form: the entity body as the page edits it, and the
// conversions to and from the API. Pure functions only (tested on their own).
import { basisOf, type AverageQuote, type AverageQuote4, type BasisPriceMode, type CommodityCurveBody, type CommodityCurveResponse, type ContractFixing, type CurveBasis } from '../../../lib/api/commodities';

export type PeriodKind = 'month' | 'quarter' | 'year' | 'custom';
export type Settlement = 'once' | 'monthly';

export interface MonthRow {
  month: string;
  last_trade_date: string;
  /** Today's futures price; null = to be built (or linked). */
  price: number | null;
  /**
   * A market-data series holding today's price instead of a typed one
   * (`undefined` = a typed value or to be built; `''` = link chosen, series
   * not picked yet).
   */
  quoteId?: string;
}

/** True when the row reads its price from a market-data series. */
export const isLinked = (row: { quoteId?: string }): boolean => row.quoteId !== undefined;

export interface AverageRow {
  kind: PeriodKind;
  /** First month of the period (`YYYY-MM`) for month / quarter / year. */
  startMonth: string;
  /** Custom dates. */
  startDate: string;
  endDate: string;
  settle: Settlement;
  price: number | null;
  /** The market-data series holding the quoted average instead of a typed price (see `MonthRow.quoteId`). */
  quoteId?: string;
  nearby: number;
  rollDays: number;
  quantityBasis: 'PerPeriod' | 'PerPricingDay';
  paymentCalendar: string;
  paymentLag: number;
  paymentConvention: string;
  discountCurveId: string;
  /** An explicit period list read from a stored quote (kept as it is). */
  explicitPeriods?: Array<{ start_date: string; end_date: string }> | null;
  /**
   * A spread quote on a basis build (engine 0.17.0-commodities.4): the price
   * is this curve's average minus the base's average over the same periods.
   */
  versusBase?: boolean;
  /** Contract builds: the base side's nearby month and roll (sent with `versusBase`). */
  baseNearby?: number;
  baseRollDays?: number;
}

/** True when the quote is a spread to the base (only meaningful on a basis build). */
export const isVersusBase = (row: AverageRow): boolean => row.versusBase === true;

/**
 * "Priced as basis to another contract": each month = the base contract's
 * price + a quoted basis (engine 0.17 commodities.3). `enabled` false = a
 * plain contract (the rest is kept while the page is open).
 */
export interface BasisForm {
  enabled: boolean;
  /** A stored commodity curve (the base). */
  baseCurveId: string;
  mode: BasisPriceMode;
  /** `SameMonth`: base month = this month minus the offset. */
  offset: number;
  /** `MonthAverage`: the base month averaged over the calendar month, and its roll. */
  nearby: number;
  rollDays: number;
  /** Basis quotes: price = base price + value. */
  quotes: Array<{ month: string; value: number | null }>;
}

export function blankBasis(): BasisForm {
  return { enabled: false, baseCurveId: '', mode: 'SameMonth', offset: 0, nearby: 1, rollDays: 0, quotes: [] };
}

export function basisFormFromApi(b: CurveBasis | null): BasisForm {
  if (!b) return blankBasis();
  return {
    enabled: true,
    baseCurveId: b.base_commodity_curve_id,
    mode: b.base_price,
    offset: b.base_month_offset ?? 0,
    nearby: b.base_nearby ?? 1,
    rollDays: b.base_roll_days_before_expiry ?? 0,
    quotes: b.quotes.map(q => ({ month: q.month, value: q.value })),
  };
}

export function basisToApi(b: BasisForm): CurveBasis {
  return {
    base_commodity_curve_id: b.baseCurveId,
    base_price: b.mode,
    ...(b.mode === 'SameMonth' ? { base_month_offset: b.offset } : { base_nearby: b.nearby, base_roll_days_before_expiry: b.rollDays }),
    quotes: b.quotes.map(q => ({ month: q.month, value: q.value as number })),
  };
}

export interface CommodityCurveForm {
  /** Server id once saved. */
  id?: string;
  name: string;
  currency: string;
  unit: string;
  as_of_date: string;
  contractId: string;
  pricingCalendar: string;
  /** Own non-pricing days (`YYYY-MM-DD`). */
  holidays: string[];
  months: MonthRow[];
  averages: AverageRow[];
  fixings: ContractFixing[];
  rule: '' | 'Flat' | 'Smooth';
  interpolation: string;
  extrapolateFlat: boolean;
  basis: BasisForm;
  /** The stored row had a basis: turning it off sends `basis: null` (a plain contract body otherwise omits it). */
  hadBasis?: boolean;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const isMonth = (s: string): boolean => MONTH_RE.test(s);
export const isDate = (s: string): boolean => DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

/** `YYYY-MM` plus n months. */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`;
}

export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export const firstDay = (month: string): string => `${month}-01`;
export const lastDay = (month: string): string => `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;

function isoOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function shiftDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return isoOf(d);
}

export function isWeekendDate(iso: string): boolean {
  const day = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * The month generator's rule: the last trade date of delivery month `month`
 * is N pricing days before day D of the month before delivery; when day D is
 * not a pricing day, N pricing days before the last pricing day preceding it
 * (D is clamped to the month's length). `isPricingDay` decides the days.
 */
export function generatedLastTradeDate(month: string, n: number, d: number, isPricingDay: (iso: string) => boolean): string {
  const prior = addMonths(month, -1);
  const day = Math.min(Math.max(1, Math.trunc(d)), daysInMonth(prior));
  let cursor = `${prior}-${String(day).padStart(2, '0')}`;
  for (let guard = 0; guard < 60 && !isPricingDay(cursor); guard += 1) cursor = shiftDays(cursor, -1);
  let found = 0;
  for (let guard = 0; guard < 400 && found < Math.max(1, Math.trunc(n)); guard += 1) {
    cursor = shiftDays(cursor, -1);
    if (isPricingDay(cursor)) found += 1;
  }
  return cursor;
}

/** Rows for `count` months from `first`, with the generator's last trade dates. */
export function generateMonths(first: string, count: number, n: number, d: number, isPricingDay: (iso: string) => boolean): MonthRow[] {
  const out: MonthRow[] = [];
  for (let i = 0; i < count; i += 1) {
    const month = addMonths(first, i);
    out.push({ month, last_trade_date: generatedLastTradeDate(month, n, d, isPricingDay), price: null });
  }
  return out;
}

/** The date range whose holidays the generator needs (`count` months from `first`). */
export function generatorRange(first: string, count: number): { start: string; end: string } {
  return { start: firstDay(addMonths(first, -2)), end: lastDay(addMonths(first, Math.max(0, count - 1))) };
}

/** True when the month's last trade date is before the as-of (expired: never used as a quote). */
export const isExpired = (row: MonthRow, asOf: string): boolean => !!row.last_trade_date && !!asOf && row.last_trade_date < asOf;

// ---------------------------------------------------------------------------
// Paste
// ---------------------------------------------------------------------------

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** `2027-01`, `2027-01-15`, `Jan-27`, `Jan 2027`, `01/2027` → `2027-01` (null when not a month). */
export function parseMonthText(text: string): string | null {
  const t = text.trim();
  if (isMonth(t)) return t;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t) && isMonth(t.slice(0, 7))) return t.slice(0, 7);
  const named = t.match(/^([A-Za-z]{3})[A-Za-z]*[\s\-/]*('?)(\d{2}|\d{4})$/);
  if (named) {
    const m = MONTH_NAMES.indexOf(named[1].toLowerCase());
    if (m < 0) return null;
    const y = named[3].length === 2 ? 2000 + Number(named[3]) : Number(named[3]);
    return `${y}-${String(m + 1).padStart(2, '0')}`;
  }
  const slash = t.match(/^(\d{1,2})[/.](\d{4})$/);
  if (slash && Number(slash[1]) >= 1 && Number(slash[1]) <= 12) return `${slash[2]}-${slash[1].padStart(2, '0')}`;
  return null;
}

/** A price cell: `60.4`, `1,060.40` (tab-separated only), empty = null; undefined when not a number. */
export function parsePriceText(text: string, thousandsComma: boolean): number | null | undefined {
  let t = text.trim();
  if (t === '' || t === '-' || t === '—') return null;
  if (thousandsComma) t = t.replace(/,/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return undefined;
  const v = Number(t);
  return Number.isFinite(v) ? v : undefined;
}

export interface PastedRow {
  month: string;
  last_trade_date?: string;
  /** Present when the paste gave a price column (null = an empty cell). */
  price?: number | null;
}

export interface PasteResult {
  rows: PastedRow[];
  /** Lines that were not understood (header lines included), 1-based. */
  skipped: Array<{ line: number; text: string }>;
}

/**
 * Parse a spreadsheet paste: tab, semicolon or comma separated, two or three
 * columns per line: `month, last trade date, price` or `month, price` or
 * `month, last trade date`. Lines that do not start with a month are skipped.
 */
export function parseQuotePaste(text: string): PasteResult {
  const rows: PastedRow[] = [];
  const skipped: PasteResult['skipped'] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    // Keep trailing tabs: an empty last cell is an empty price.
    const line = raw.replace(/^ +| +$/g, '');
    if (!line.trim()) return;
    const tabbed = line.includes('\t');
    const cells = (tabbed ? line.split('\t') : line.includes(';') ? line.split(';') : line.split(',')).map(c => c.trim());
    while (cells.length > 0 && cells[cells.length - 1] === '' && cells.length > 3) cells.pop();
    const month = parseMonthText(cells[0] ?? '');
    if (!month || cells.length < 2 || cells.length > 3) {
      skipped.push({ line: i + 1, text: raw });
      return;
    }
    if (cells.length === 3) {
      const date = cells[1];
      const price = parsePriceText(cells[2], tabbed);
      if (!isDate(date) || price === undefined) {
        skipped.push({ line: i + 1, text: raw });
        return;
      }
      rows.push({ month, last_trade_date: date, price });
      return;
    }
    if (isDate(cells[1])) {
      rows.push({ month, last_trade_date: cells[1] });
      return;
    }
    const price = parsePriceText(cells[1], tabbed);
    if (price === undefined) {
      skipped.push({ line: i + 1, text: raw });
      return;
    }
    rows.push({ month, price });
  });
  return { rows, skipped };
}

/** Merge pasted rows into the sheet: same month = update the given columns; a new month = a new row (sorted). */
export function mergePaste(months: MonthRow[], pasted: PastedRow[]): { months: MonthRow[]; added: number; updated: number; missingDates: string[] } {
  const byMonth = new Map(months.map(r => [r.month, { ...r }]));
  let added = 0;
  let updated = 0;
  for (const p of pasted) {
    const row = byMonth.get(p.month);
    if (row) {
      if (p.last_trade_date !== undefined) row.last_trade_date = p.last_trade_date;
      // A pasted price is a typed value: it replaces a link on that row.
      if (p.price !== undefined) {
        row.price = p.price;
        delete row.quoteId;
      }
      updated += 1;
    } else {
      byMonth.set(p.month, { month: p.month, last_trade_date: p.last_trade_date ?? '', price: p.price ?? null });
      added += 1;
    }
  }
  const merged = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
  return { months: merged, added, updated, missingDates: merged.filter(r => !r.last_trade_date).map(r => r.month) };
}

// ---------------------------------------------------------------------------
// Average quotes
// ---------------------------------------------------------------------------

const QUARTER_STARTS = new Set(['01', '04', '07', '10']);

/** The months a period spans (inclusive), `YYYY-MM`. */
export function monthsBetween(startMonth: string, endMonth: string): string[] {
  const out: string[] = [];
  for (let m = startMonth, guard = 0; m <= endMonth && guard < 600; m = addMonths(m, 1), guard += 1) out.push(m);
  return out;
}

/** First and last date of an average row's period. */
export function periodDates(row: AverageRow): { start: string; end: string } {
  switch (row.kind) {
    case 'month':
      return { start: firstDay(row.startMonth), end: lastDay(row.startMonth) };
    case 'quarter':
      return { start: firstDay(row.startMonth), end: lastDay(addMonths(row.startMonth, 2)) };
    case 'year':
      return { start: firstDay(row.startMonth), end: lastDay(addMonths(row.startMonth, 11)) };
    default:
      return { start: row.startDate, end: row.endDate };
  }
}

/** Number of settlement periods of a row (one when settled once). */
export function periodCount(row: AverageRow): number {
  if (row.explicitPeriods?.length) return row.explicitPeriods.length;
  if (row.settle === 'once') return 1;
  const { start, end } = periodDates(row);
  if (!isDate(start) || !isDate(end) || end < start) return 1;
  return monthsBetween(start.slice(0, 7), end.slice(0, 7)).length;
}

/** Payment terms, quantity basis and the discount curve apply only to several periods. */
export const needsPaymentTerms = (row: AverageRow): boolean => periodCount(row) > 1;

/** Short label of a period ("Jan-27", "Q1-27", "Cal-27", "2027-01-10 → 2027-02-20"). */
export function periodLabel(row: AverageRow): string {
  const short = (m: string) => {
    const [y, mm] = m.split('-');
    return `${MONTH_NAMES[Number(mm) - 1]?.replace(/^./, c => c.toUpperCase()) ?? mm}-${y.slice(2)}`;
  };
  if (row.explicitPeriods?.length) return `${row.explicitPeriods.length} periods`;
  if (!isMonth(row.startMonth) && row.kind !== 'custom') return '—';
  switch (row.kind) {
    case 'month':
      return short(row.startMonth);
    case 'quarter':
      return `Q${Math.floor((Number(row.startMonth.slice(5)) - 1) / 3) + 1}-${row.startMonth.slice(2, 4)}`;
    case 'year':
      return row.startMonth.endsWith('-01') ? `Cal-${row.startMonth.slice(2, 4)}` : `12 months from ${short(row.startMonth)}`;
    default:
      return `${row.startDate || '?'} → ${row.endDate || '?'}`;
  }
}

export interface LinkProposal {
  index: number;
  month: string;
  /** The id by the naming rule (null when the currency or contract id cannot form one). */
  quoteId: string | null;
  exists: boolean;
  /** Already linked to that id. */
  linked: boolean;
}

/**
 * "Link all months": the series id the naming rule gives each live month
 * (expired months are left as they are) and whether it exists.
 */
export function proposeMonthLinks(
  months: MonthRow[],
  asOf: string,
  idFor: (month: string) => string | null,
  known: Set<string>,
): LinkProposal[] {
  return months
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => isMonth(row.month) && !isExpired(row, asOf))
    .map(({ row, index }) => {
      const quoteId = idFor(row.month);
      return { index, month: row.month, quoteId, exists: !!quoteId && known.has(quoteId), linked: !!quoteId && row.quoteId === quoteId };
    });
}

/** Link the rows whose proposed series exists (their typed price is dropped); the others are left as they are. */
export function applyMonthLinks(months: MonthRow[], proposals: LinkProposal[]): MonthRow[] {
  const byIndex = new Map(proposals.filter(p => p.exists && p.quoteId).map(p => [p.index, p.quoteId as string]));
  return months.map((row, i) => (byIndex.has(i) ? { ...row, price: null, quoteId: byIndex.get(i) } : row));
}

/**
 * The period part of an average quote's series id: `2027-07` (a month),
 * `2027Q3` (a quarter), `2027H2` (a half year), `2027` (a calendar year).
 * Custom dates count when they cover exactly such a period (whole months,
 * aligned); otherwise, and for an explicit period list, null.
 */
export function averageSeriesPeriod(row: AverageRow): string | null {
  if (row.explicitPeriods?.length) return null;
  const { start, end } = periodDates(row);
  if (!isDate(start) || !isDate(end) || !start.endsWith('-01')) return null;
  const sm = start.slice(0, 7);
  const em = end.slice(0, 7);
  if (end !== lastDay(em) || em < sm) return null;
  const n = monthsBetween(sm, em).length;
  const year = sm.slice(0, 4);
  const m = Number(sm.slice(5));
  if (n === 1) return sm;
  if (n === 3 && (m - 1) % 3 === 0) return `${year}Q${(m - 1) / 3 + 1}`;
  if (n === 6 && (m === 1 || m === 7)) return `${year}H${m === 1 ? 1 : 2}`;
  if (n === 12 && m === 1) return year;
  return null;
}

export interface AverageLinkProposal {
  index: number;
  /** The id by the naming rule; null = no id for this period (`skipped` says why). */
  quoteId: string | null;
  exists: boolean;
  linked: boolean;
  skipped?: string;
}

/** "Link all prices" for the average quotes: an id per card's period; custom periods that are not a month / quarter / half / year are skipped. */
export function proposeAverageLinks(averages: AverageRow[], idFor: (period: string) => string | null, known: Set<string>): AverageLinkProposal[] {
  return averages.map((row, index) => {
    const period = averageSeriesPeriod(row);
    if (!period) return { index, quoteId: null, exists: false, linked: false, skipped: row.explicitPeriods?.length ? 'explicit period list' : 'custom period' };
    const quoteId = idFor(period);
    return { index, quoteId, exists: !!quoteId && known.has(quoteId), linked: !!quoteId && row.quoteId === quoteId };
  });
}

/** Link the average quotes whose proposed series exists; the others are left as they are. */
export function applyAverageLinks(averages: AverageRow[], proposals: AverageLinkProposal[]): AverageRow[] {
  const byIndex = new Map(proposals.filter(p => p.exists && p.quoteId).map(p => [p.index, p.quoteId as string]));
  return averages.map((row, i) => (byIndex.has(i) ? { ...row, price: null, quoteId: byIndex.get(i) } : row));
}

export function blankAverage(startMonth: string): AverageRow {
  return {
    kind: 'month',
    startMonth,
    startDate: firstDay(startMonth),
    endDate: lastDay(startMonth),
    settle: 'once',
    price: null,
    nearby: 1,
    rollDays: 0,
    quantityBasis: 'PerPeriod',
    paymentCalendar: 'UnitedStates',
    paymentLag: 5,
    paymentConvention: 'Following',
    discountCurveId: '',
  };
}

/** The stored quote → a form row. */
export function averageFromApi(q: AverageQuote): AverageRow {
  const p = q.periods ?? {};
  const start = p.start_date ?? '';
  const end = p.end_date ?? '';
  const base: AverageRow = {
    ...blankAverage(start ? start.slice(0, 7) : ''),
    price: q.quote_id ? null : (q.price ?? null),
    ...(q.quote_id ? { quoteId: q.quote_id } : {}),
    nearby: q.nearby,
    rollDays: q.roll_days_before_expiry,
    settle: p.frequency === 'Once' || !p.frequency ? 'once' : 'monthly',
    quantityBasis: q.quantity_basis ?? 'PerPeriod',
    paymentCalendar: q.payment_calendar ?? 'UnitedStates',
    paymentLag: q.payment_lag ?? 5,
    paymentConvention: q.payment_convention ?? 'Following',
    discountCurveId: q.discount_curve_id ?? '',
    ...((q as AverageQuote4).versus_base
      ? { versusBase: true, baseNearby: (q as AverageQuote4).base_nearby ?? 1, baseRollDays: (q as AverageQuote4).base_roll_days_before_expiry ?? 0 }
      : {}),
  };
  if (p.periods?.length) {
    return { ...base, kind: 'custom', startDate: p.periods[0].start_date, endDate: p.periods[p.periods.length - 1].end_date, explicitPeriods: p.periods };
  }
  const settle: Settlement = p.frequency === 'Monthly' ? 'monthly' : 'once';
  if (isDate(start) && isDate(end) && start.endsWith('-01')) {
    const sm = start.slice(0, 7);
    const em = end.slice(0, 7);
    if (end === lastDay(em)) {
      const n = monthsBetween(sm, em).length;
      if (n === 1 && settle === 'once') return { ...base, kind: 'month', startMonth: sm, settle };
      if (n === 3 && QUARTER_STARTS.has(sm.slice(5))) return { ...base, kind: 'quarter', startMonth: sm, settle };
      if (n === 12) return { ...base, kind: 'year', startMonth: sm, settle };
    }
  }
  return { ...base, kind: 'custom', startDate: start, endDate: end, settle };
}

/**
 * A form row → the API quote (payment terms only with several periods). With
 * `basis` (the curve is a basis build), a spread quote adds `versus_base` and,
 * on a contract, the base side's nearby / roll; without it the flag is never
 * sent (the engine refuses `versus_base` outside a basis build).
 */
export function averageToApi(row: AverageRow, basis: 'contract' | 'spot' | null = null): AverageQuote4 {
  const { start, end } = periodDates(row);
  const periods = row.explicitPeriods?.length
    ? { periods: row.explicitPeriods }
    : { start_date: start, end_date: end, frequency: row.settle === 'once' ? ('Once' as const) : ('Monthly' as const) };
  const quote: AverageQuote4 = {
    ...(isLinked(row) ? { quote_id: row.quoteId } : { price: row.price as number }),
    periods,
    nearby: row.nearby,
    roll_days_before_expiry: row.rollDays,
  };
  if (basis && isVersusBase(row)) {
    quote.versus_base = true;
    if (basis === 'contract') {
      quote.base_nearby = row.baseNearby ?? 1;
      quote.base_roll_days_before_expiry = row.baseRollDays ?? 0;
    }
  }
  if (needsPaymentTerms(row)) {
    quote.quantity_basis = row.quantityBasis;
    quote.payment_calendar = row.paymentCalendar;
    quote.payment_lag = row.paymentLag;
    quote.payment_convention = row.paymentConvention;
    if (row.discountCurveId) quote.discount_curve_id = row.discountCurveId;
  }
  return quote;
}

// ---------------------------------------------------------------------------
// Form ↔ API
// ---------------------------------------------------------------------------

export function blankCurveForm(asOf: string): CommodityCurveForm {
  return {
    name: '',
    currency: 'USD',
    unit: '',
    as_of_date: asOf,
    contractId: '',
    pricingCalendar: 'WeekendsOnly',
    holidays: [],
    months: [],
    averages: [],
    fixings: [],
    rule: '',
    interpolation: 'Linear',
    extrapolateFlat: false,
    basis: blankBasis(),
  };
}

export function curveFormFromApi(row: CommodityCurveResponse): CommodityCurveForm {
  return {
    id: row.id,
    name: row.name,
    currency: row.currency,
    unit: row.unit ?? '',
    as_of_date: row.as_of_date,
    contractId: row.contract.id,
    pricingCalendar: row.contract.pricing_calendar,
    holidays: [...(row.contract.pricing_holidays ?? [])],
    months: row.contract.months.map(m =>
      m.quote_id ? { month: m.month, last_trade_date: m.last_trade_date, price: null, quoteId: m.quote_id } : { month: m.month, last_trade_date: m.last_trade_date, price: m.price ?? null },
    ),
    averages: (row.average_quotes ?? []).map(averageFromApi),
    fixings: (row.contract.fixings ?? []).map(f => ({ ...f })),
    rule: row.rule ?? '',
    interpolation: row.interpolation ?? '',
    extrapolateFlat: row.extrapolate_flat,
    basis: basisFormFromApi(basisOf(row as { basis?: unknown })),
    ...(basisOf(row as { basis?: unknown }) ? { hadBasis: true } : {}),
  };
}

/** The entity body (create / patch / inline build). */
export function curveBodyFromForm(form: CommodityCurveForm): CommodityCurveBody & { basis?: CurveBasis | null } {
  const body: CommodityCurveBody & { basis?: CurveBasis | null } = {
    name: form.name.trim(),
    currency: form.currency.trim(),
    unit: form.unit.trim() || null,
    as_of_date: form.as_of_date,
    contract: {
      id: form.contractId.trim(),
      pricing_calendar: form.pricingCalendar,
      pricing_holidays: form.holidays,
      months: form.months.map(m =>
        isLinked(m)
          ? { month: m.month, last_trade_date: m.last_trade_date, quote_id: m.quoteId }
          : m.price === null
            ? { month: m.month, last_trade_date: m.last_trade_date }
            : { month: m.month, last_trade_date: m.last_trade_date, price: m.price },
      ),
      fixings: form.fixings,
    },
    average_quotes: form.averages.map(a => averageToApi(a, form.basis?.enabled ? 'contract' : null)),
    rule: form.rule || null,
    interpolation: (form.interpolation || null) as CommodityCurveBody['interpolation'],
    extrapolate_flat: form.extrapolateFlat,
  };
  if (form.basis?.enabled) body.basis = basisToApi(form.basis);
  else if (form.hadBasis) body.basis = null;
  return body;
}

/**
 * Why the form cannot be built yet (null = send it). Only what the request
 * needs to be well formed; every rule about the quotes is the engine's.
 */
export function buildBlocker(form: CommodityCurveForm): string | null {
  if (!form.currency.trim()) return 'Enter the currency.';
  if (!isDate(form.as_of_date)) return 'Enter the as-of date.';
  if (!form.contractId.trim()) return 'Enter the contract id.';
  if (!form.pricingCalendar) return 'Choose the pricing calendar.';
  if (form.months.length === 0) return 'Add the contract months (paste them, or use the month generator).';
  const badMonth = form.months.findIndex(m => !isMonth(m.month));
  if (badMonth >= 0) return `Row ${badMonth + 1}: the month must be YYYY-MM.`;
  const badDate = form.months.findIndex(m => !isDate(m.last_trade_date));
  if (badDate >= 0) return `${form.months[badDate].month}: enter the last trade date.`;
  const unpicked = form.months.findIndex(m => isLinked(m) && !m.quoteId);
  if (unpicked >= 0) return `${form.months[unpicked].month}: choose the series, or type the price instead.`;
  const badAvg = form.averages.findIndex(a => (isLinked(a) ? !a.quoteId : a.price === null) || !isDate(periodDates(a).start) || !isDate(periodDates(a).end));
  if (badAvg >= 0) return `Average quote ${badAvg + 1}: enter the period and the price (or choose its series).`;
  const orphanSpread = form.averages.findIndex(a => isVersusBase(a) && !form.basis?.enabled);
  if (orphanSpread >= 0) return `Average quote ${orphanSpread + 1} is a spread to the base: price the curve as a basis, or untick "versus base".`;
  const badFixing = form.fixings.findIndex(f => !isMonth(f.month) || !isDate(f.date) || typeof f.value !== 'number');
  if (badFixing >= 0) return `Fixing ${badFixing + 1}: enter the month, the date and the value.`;
  const b = form.basis;
  if (b?.enabled) {
    if (!b.baseCurveId) return 'Basis: choose the base contract.';
    if (form.id && b.baseCurveId === form.id) return 'Basis: a contract cannot be its own base.';
    if (b.mode === 'SameMonth' && !(Number.isInteger(b.offset) && b.offset >= 0)) return 'Basis: the month offset must be 0 or more.';
    const badQ = b.quotes.findIndex(q => !isMonth(q.month) || q.value === null);
    if (badQ >= 0) return `Basis quote ${badQ + 1}: choose the month and enter the basis.`;
    const seen = new Set<string>();
    const dup = b.quotes.findIndex(q => (seen.has(q.month) ? true : (seen.add(q.month), false)));
    if (dup >= 0) return `Basis quote ${dup + 1}: ${b.quotes[dup].month} has two basis quotes.`;
  }
  return null;
}

/** Months that have both a typed / linked price and a basis quote (the engine refuses them: `BasisAndPrice`). */
export function basisPriceClashes(form: CommodityCurveForm): string[] {
  if (!form.basis?.enabled) return [];
  const priced = new Set(form.months.filter(m => m.price !== null || isLinked(m)).map(m => m.month));
  return form.basis.quotes.filter(q => priced.has(q.month)).map(q => q.month);
}

/** Holidays text (one date per line or comma separated) → sorted unique dates; invalid entries returned apart. */
export function parseHolidays(text: string): { dates: string[]; invalid: string[] } {
  const parts = text.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
  const dates = new Set<string>();
  const invalid: string[] = [];
  for (const p of parts) {
    if (isDate(p)) dates.add(p);
    else invalid.push(p);
  }
  return { dates: [...dates].sort(), invalid };
}
