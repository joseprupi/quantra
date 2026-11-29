// Where a refused build is shown on the curve form, and what it says: a plain
// lead line built from the engine's structured details (reason, field, the
// quote and what it depends on) with the rows' own labels and 1-based numbers;
// the engine's sentence (request indexes) is kept underneath, never parsed.
import { averageRowOfField, basisQuoteRowOfField, monthRowOfField, type BuildRefusal } from '../../../lib/api/commodities';
import type { AverageRowState } from './AverageQuotes';
import type { RowNote } from './QuoteSheet';
import { isMonth, periodDates, type AverageRow, type BasisForm, type MonthRow } from './curveForm';

/** What the refusal text needs from the curve form (the basis and a name for a curve id are optional). */
export interface RefusalForm {
  averages: AverageRow[];
  months: MonthRow[];
  basis?: BasisForm;
  /** A stored curve's name from its id (or the name itself when the backend gives a name). */
  curveName?: (ref: string) => string;
}

/** Reasons about the basis set-up (shown on the basis card). */
export const BASIS_REASONS = new Set(['UnknownBase', 'BaseNotContract', 'BasisCycle', 'BaseNotDetermined', 'BasisAndPrice', 'BasisOnExpiredMonth']);

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** `2027-03` → "March 2027". */
export function monthName(month: string): string {
  if (!isMonth(month)) return month;
  return `${MONTH_NAMES[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
}

/** An average quote's period in words: "March 2027", "Q1 2027", "Cal 2027", "2027-01-10 to 2027-02-20". */
export function averagePeriodName(row: AverageRow | undefined): string {
  if (!row) return 'an average quote';
  if (row.explicitPeriods?.length) return `${row.explicitPeriods.length} periods from ${row.explicitPeriods[0].start_date}`;
  const m = row.startMonth;
  switch (row.kind) {
    case 'month':
      return monthName(m);
    case 'quarter':
      return isMonth(m) ? `Q${Math.floor((Number(m.slice(5)) - 1) / 3) + 1} ${m.slice(0, 4)}` : 'a quarter';
    case 'year':
      return isMonth(m) ? (m.endsWith('-01') ? `Cal ${m.slice(0, 4)}` : `12 months from ${monthName(m)}`) : 'a year';
    default: {
      const { start, end } = periodDates(row);
      return `${start || '?'} to ${end || '?'}`;
    }
  }
}

/** "average quote 2 (Q1 2027, 53)". */
export function averageRef(index: number, row: AverageRow | undefined, withPrice = true): string {
  const price = withPrice && row && row.price !== null ? `, ${fmtNum(row.price)}` : '';
  return `average quote ${index + 1} (${averagePeriodName(row)}${price})`;
}

function fmtNum(v: number, digits = 6): string {
  return String(Number(v.toFixed(digits)));
}

/** "a, b and c". */
export function listWords(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const monthsWords = (months: string[]) => listWords(months.map(monthName));

/**
 * The lead line of a refusal: what is wrong, in the page's own words (row
 * labels, 1-based numbers, months by name), never an index path.
 */
export function refusalLead(r: BuildRefusal, form: RefusalForm): string {
  const avg = r.averageQuote;
  const monthRow = monthRowOfField(r.field);
  const monthOf = r.month ?? (monthRow !== undefined ? form.months[monthRow]?.month : undefined);
  const months = r.months.length ? r.months : monthOf ? [monthOf] : [];
  const lookup = (id: string) => {
    const n = form.curveName?.(id);
    return n && n !== id ? n : undefined;
  };
  const nameOf = (ref: string) => lookup(ref) ?? (ref === r.baseCurve ? r.baseCurveName : undefined) ?? ref;
  if (r.commodityCurveRole === 'base' && r.reason !== 'BasisCycle') {
    const base = (r.commodityCurveId && lookup(r.commodityCurveId)) || r.commodityCurve || 'the base contract';
    return `The base contract ${base} cannot be built (${r.reason}): fix it on its own page, or choose another base. The engine's message is below.`;
  }
  switch (r.reason) {
    case 'QuoteConflict': {
      const row = avg !== undefined ? form.averages[avg] : undefined;
      const linkedTo = (q?: string) => (q ? ` (series ${q})` : '');
      const others = r.dependsOn.map(d =>
        d.month ? `the ${monthName(d.month)} futures price${linkedTo(d.quote_id)}` : d.date ? `the ${d.date} price${linkedTo(d.quote_id)}` : d.average_quote !== undefined ? `${averagePeriodName(form.averages[d.average_quote])}${linkedTo(d.quote_id)}` : '',
      ).filter(Boolean);
      const quoted = r.quotedValue ?? row?.price ?? undefined;
      const read = r.quoteId ? ` read from ${r.quoteId}${r.resolvedDate ? ` on ${r.resolvedDate}` : ''}` : '';
      const head = `This quote (${averagePeriodName(row)}${quoted !== undefined && quoted !== null ? `, ${fmtNum(quoted)}` : ''}${read}) disagrees with the others`;
      const implied = r.impliedValue !== undefined ? `${others.length ? `${listWords(others)} already imply` : 'they imply'} ${fmtNum(r.impliedValue, 4)}` : '';
      const gap = r.gap !== undefined ? ` Gap ${fmtNum(r.gap, 4)}.` : '';
      return `${head}${implied ? `: ${implied}.` : '.'}${gap}`;
    }
    case 'RuleRequired':
      return `The quotes do not determine ${monthsWords(months) || 'every month they touch'}: choose how to set ${months.length === 1 ? 'it' : 'them'} (Flat or Smooth).`;
    case 'FlatCannotResolve':
      return `Flat cannot set ${monthsWords(months) || 'the open months'}${avg !== undefined ? ` and still reprice ${averageRef(avg, form.averages[avg])}` : ''}${r.gap !== undefined ? ` (gap ${fmtNum(r.gap, 4)})` : ''}. Try Smooth, or add a quote.`;
    case 'SmoothNotUnique':
      return `Smooth has no single answer for ${monthsWords(months) || 'the open months'}. Try Flat, or add a quote.`;
    case 'MonthOutsideRange':
      return `${monthsWords(months) || 'A month'} ${months.length > 1 ? 'lie' : 'lies'} beyond the determined months: add a quote there or tick "Hold the nearest quote flat".`;
    case 'NonPositivePrice':
      return `${monthsWords(months) || 'A month'}: LogLinear needs every quoted price above 0. Change the price or the interpolation.`;
    case 'QuoteHasNoLiveMonth':
      return `${avg !== undefined ? capital(averageRef(avg, form.averages[avg])) : 'An average quote'} has nothing left to build: every pricing day is already fixed or every period paid.`;
    case 'InterpolationRequired':
      return `${monthsWords(months) || 'Some months'} ${months.length === 1 ? 'has' : 'have'} no price and no quote reads ${months.length === 1 ? 'it' : 'them'}: choose an interpolation.`;
    case 'NoPricedMonth':
      return `No month is determined, so ${monthsWords(months) || 'the other months'} cannot be filled: add a futures price or an average quote.`;
    case 'NotFinite':
      return `${monthsWords(months) || 'A month'}: the built price is not a finite number. Check the quotes around it.`;
    case 'UnknownBase':
      return `The base contract${r.baseCurve ? ` (${nameOf(r.baseCurve)})` : ''} cannot be found: it may have been deleted. Choose another base.`;
    case 'BaseNotContract':
      return `The base must be one futures contract${r.baseCurve ? `; ${nameOf(r.baseCurve)} is not` : ''} (a spot price, or two curves with the same contract id). Choose another base.`;
    case 'BasisCycle': {
      const names = r.cycle.map(e => (e.id ? lookup(e.id) : undefined) ?? e.name ?? e.id ?? '?');
      return names.length
        ? `The bases go round in a circle: ${names.join(' → ')} → ${names[0]}. A contract cannot be priced from itself; choose another base.`
        : 'The bases go round in a circle: a contract cannot be priced from itself. Choose another base.';
    }
    case 'BaseNotDetermined':
      return `${monthOf ? `${monthName(monthOf)}` : 'A month'} has no base price: ${r.baseMonth ? `${monthName(r.baseMonth)} of ` : 'the base month of '}${r.baseCurve ? nameOf(r.baseCurve) : 'the base contract'} is not listed, expired without a fixing, or cannot be averaged. Add that month to the base, or change the offset.`;
    case 'BasisAndPrice':
      return `${monthOf ? monthName(monthOf) : 'A month'} has both a futures price and a basis quote: keep one of them.`;
    case 'BasisOnExpiredMonth':
      return `${monthOf ? monthName(monthOf) : 'A month'} has expired: it cannot take a basis quote. Remove the quote.`;
    case 'NotFound':
      return `${avg !== undefined ? capital(averageRef(avg, form.averages[avg])) : 'This curve'} refers to something that does not exist (the discount curve may have been deleted).`;
    default: {
      if (basisQuoteRowOfField(r.field) !== undefined) return `Basis quote ${basisQuoteRowOfField(r.field)! + 1} is not accepted by the engine; see its message below.`;
      if (r.field?.startsWith('basis')) return 'The basis set-up is not accepted by the engine; see its message below.';
      const where = avg !== undefined ? capital(averageRef(avg, form.averages[avg], false)) : monthOf ? `The ${monthName(monthOf)} row` : r.field ? fieldName(r.field) : null;
      return where ? `${where} is not accepted by the engine; see its message below.` : 'The engine refused this curve; see its message below.';
    }
  }
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);


function fieldName(field: string): string {
  if (field.startsWith('contract.pricing_holidays')) return 'The own holidays';
  if (field.startsWith('contract.pricing_calendar')) return 'The pricing calendar';
  if (field.startsWith('contract.fixings')) {
    const k = field.match(/fixings\[(\d+)\]/);
    return k ? `Fixing ${Number(k[1]) + 1}` : 'The fixings';
  }
  if (field.startsWith('contract.id')) return 'The contract id';
  if (field === 'rule') return 'The rule';
  if (field === 'interpolation') return 'The interpolation';
  if (field === 'extrapolate_flat') return 'The setting "beyond the quotes"';
  return 'An input';
}


const SETTINGS_FIELDS = new Set(['rule', 'interpolation', 'extrapolate_flat']);

/** Where a refusal shows: a quote-sheet row, an average-quote row, a settings field or the top. */
export function refusalTargets(r: BuildRefusal | null, form: RefusalForm = { averages: [], months: [] }): {
  monthNotes: Map<number, RowNote>;
  /** Messages on basis quote rows (by index). */
  basisNotes: Map<number, RowNote>;
  /** A basis refusal about the set-up (base, mode): shown at the top of the basis card. */
  basisMessage?: string;
  averageStates: Map<number, AverageRowState>;
  highlightedMonths: Set<string>;
  settingsField?: string;
  top: boolean;
  /** The plain lead line (null without a refusal). */
  lead: string | null;
} {
  const monthNotes = new Map<number, RowNote>();
  const basisNotes = new Map<number, RowNote>();
  const averageStates = new Map<number, AverageRowState>();
  const highlightedMonths = new Set<string>();
  if (!r) return { monthNotes, basisNotes, averageStates, highlightedMonths, top: false, lead: null };
  const lead = refusalLead(r, form);
  // A refusal about a base built for this curve: its fields are the base's rows, not this form's.
  if (r.commodityCurveRole === 'base' && r.reason !== 'BasisCycle') {
    return { monthNotes, basisNotes, basisMessage: lead, averageStates, highlightedMonths, top: false, lead };
  }
  if (BASIS_REASONS.has(r.reason) || r.field?.startsWith('basis')) {
    const monthOf = r.month ?? (monthRowOfField(r.field) !== undefined ? form.months[monthRowOfField(r.field)!]?.month : undefined);
    let row = basisQuoteRowOfField(r.field);
    if (row === undefined && monthOf && form.basis) {
      const k = form.basis.quotes.findIndex(q => q.month === monthOf);
      if (k >= 0) row = k;
    }
    if (row !== undefined) basisNotes.set(row, { tone: 'error', text: lead });
    if (monthOf) {
      const m = form.months.findIndex(x => x.month === monthOf);
      if (m >= 0) monthNotes.set(m, { tone: 'error', text: lead });
    }
    const onRows = row !== undefined || monthNotes.size > 0;
    // A missing base price is fixed on the base or the offset: say it on the card too.
    const basisMessage = !onRows || r.reason === 'BaseNotDetermined' ? lead : undefined;
    return { monthNotes, basisNotes, basisMessage, averageStates, highlightedMonths, top: false, lead };
  }
  if (r.reason === 'QuoteConflict' && r.averageQuote !== undefined) {
    averageStates.set(r.averageQuote, { conflict: { message: r.message, lead, implied: r.impliedValue, quoted: r.quotedValue, gap: r.gap } });
    for (const d of r.dependsOn) {
      if (d.month) highlightedMonths.add(d.month);
      if (d.average_quote !== undefined && d.average_quote !== r.averageQuote) averageStates.set(d.average_quote, { ...(averageStates.get(d.average_quote) ?? {}), highlighted: true });
    }
    return { monthNotes, basisNotes, averageStates, highlightedMonths, top: false, lead };
  }
  if (r.reason === 'RuleRequired') return { monthNotes, basisNotes, averageStates, highlightedMonths, top: false, lead };
  const monthRow = monthRowOfField(r.field);
  if (monthRow !== undefined) {
    monthNotes.set(monthRow, { tone: 'error', text: lead });
    return { monthNotes, basisNotes, averageStates, highlightedMonths, top: false, lead };
  }
  const avgRow = averageRowOfField(r.field) ?? r.averageQuote;
  if (avgRow !== undefined) {
    averageStates.set(avgRow, { message: lead, engineMessage: r.message });
    return { monthNotes, basisNotes, averageStates, highlightedMonths, top: false, lead };
  }
  if (r.field && SETTINGS_FIELDS.has(r.field)) return { monthNotes, basisNotes, averageStates, highlightedMonths, settingsField: r.field, top: false, lead };
  return { monthNotes, basisNotes, averageStates, highlightedMonths, top: true, lead };
}

