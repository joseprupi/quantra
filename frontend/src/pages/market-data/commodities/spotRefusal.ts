// Where a refused spot build is shown on the spot price form, and what it
// says: the plain lead line from the engine's structured details (reason,
// the point date, the average quote, what a conflicting quote depends on),
// with the page's own labels and 1-based numbers. The engine's sentence is
// kept underneath, never parsed.
import { averageRowOfField, basisQuoteRowOfField, pointRowOfField, type BuildRefusal } from '../../../lib/api/commodities';
import type { AverageRowState } from './AverageQuotes';
import type { RowNote } from './QuoteSheet';
import type { AverageRow } from './curveForm';
import { averagePeriodName, averageRef, listWords } from './refusal';

export interface SpotRefusalForm {
  points: Array<{ date: string; price: number | null }>;
  averages: AverageRow[];
  /** Basis quotes by date (engine 0.17.0-commodities.4). */
  basis?: { enabled: boolean; quotes: Array<{ date: string; value: number | null }> };
  /** A stored spot price's name from its id. */
  spotName?: (ref: string) => string | undefined;
}

/** Reasons about the basis set-up of a spot (shown on the basis card). */
export const SPOT_BASIS_REASONS = new Set(['UnknownBase', 'BaseNotSpot', 'BaseNotContract', 'BasisCycle', 'BaseNotDetermined', 'BasisAndPrice']);

const fmtNum = (v: number, digits = 6) => String(Number(v.toFixed(digits)));
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const datesWords = (dates: string[], max = 6) => (dates.length > max ? `${listWords(dates.slice(0, max))} and ${dates.length - max} more` : listWords(dates));

/** The dates a refusal is about (spot builds name points by date; `months` is read too in case the backend reuses it). */
export function refusalDates(r: BuildRefusal): string[] {
  if (r.dates.length) return r.dates;
  if (r.months.length) return r.months;
  return r.date ? [r.date] : [];
}

export function spotRefusalLead(r: BuildRefusal, form: SpotRefusalForm): string {
  const avg = r.averageQuote;
  const pointRow = pointRowOfField(r.field);
  const date = r.date ?? (pointRow !== undefined ? form.points[pointRow]?.date : undefined);
  const dates = refusalDates(r);
  const nameOf = (ref: string) => form.spotName?.(ref) ?? (ref === r.baseCurve ? r.baseCurveName : undefined) ?? ref;
  if (r.commodityCurveRole === 'base' && r.reason !== 'BasisCycle') {
    const base = (r.commodityCurveId && form.spotName?.(r.commodityCurveId)) || r.commodityCurve || 'the base spot price';
    return `The base spot price ${base} cannot be built (${r.reason}): fix it on its own page, or choose another base. The engine's message is below.`;
  }
  switch (r.reason) {
    case 'QuoteConflict': {
      const row = avg !== undefined ? form.averages[avg] : undefined;
      const others = r.dependsOn
        .map(d => (d.date ? `the ${d.date} price` : d.average_quote !== undefined ? averagePeriodName(form.averages[d.average_quote]) : d.month ? `the ${d.month} price` : ''))
        .filter(Boolean);
      const quoted = r.quotedValue ?? row?.price ?? undefined;
      const head = `This quote (${averagePeriodName(row)}${quoted !== undefined && quoted !== null ? `, ${fmtNum(quoted)}` : ''}) disagrees with the others`;
      const implied = r.impliedValue !== undefined ? `${others.length ? `${listWords(others)} already imply` : 'they imply'} ${fmtNum(r.impliedValue, 4)}` : '';
      return `${head}${implied ? `: ${implied}.` : '.'}${r.gap !== undefined ? ` Gap ${fmtNum(r.gap, 4)}.` : ''}`;
    }
    case 'RuleRequired':
      return `The quotes do not determine the points on ${datesWords(dates) || 'some dates'}: choose how to set ${dates.length === 1 ? 'it' : 'them'} (Flat or Smooth).`;
    case 'FlatCannotResolve':
      return `Flat cannot set the points on ${datesWords(dates) || 'the open dates'}${avg !== undefined ? ` and still reprice ${averageRef(avg, form.averages[avg])}` : ''}. Try Smooth, or add a point price.`;
    case 'SmoothNotUnique':
      return `Smooth has no single answer for the points on ${datesWords(dates) || 'the open dates'}. Try Flat, or add a point price.`;
    case 'DateOutsideRange': {
      const isPoint = date !== undefined && form.points.some(p => p.date === date);
      if (avg !== undefined && !isPoint)
        return `${capital(averageRef(avg, form.averages[avg]))} reads the spot on ${date ?? 'a day'}, outside the determined points: add a point there or tick "Hold the nearest point flat".`;
      return `The point on ${date ?? 'a date'} lies outside the determined points: give it a price, add a quote that reads it, or tick "Hold the nearest point flat".`;
    }
    case 'NoPricedPoint':
      return `No point is determined, so ${datesWords(dates) || 'the other points'} cannot be filled: give a point a price or add an average quote.`;
    case 'QuoteHasNoLiveMonth':
      return `${avg !== undefined ? capital(averageRef(avg, form.averages[avg])) : 'An average quote'} has nothing left to build: every pricing day is already fixed or every period paid.`;
    case 'NotFinite':
      return `The point on ${date ?? 'a date'}: the built price is not a finite number. Check the quotes around it.`;
    case 'NotFound':
      return `${avg !== undefined ? capital(averageRef(avg, form.averages[avg])) : 'This spot price'} refers to something that does not exist (the discount curve may have been deleted).`;
    case 'UnknownBase':
      return `The base spot price${r.baseCurve ? ` (${nameOf(r.baseCurve)})` : ''} cannot be found: it may have been deleted. Choose another base.`;
    case 'BaseNotSpot':
    case 'BaseNotContract':
      return `The base of a spot price must be another spot price${r.baseCurve ? `; ${nameOf(r.baseCurve)} is not` : ''}. Choose another base.`;
    case 'BasisCycle': {
      const names = r.cycle.map(e => (e.id ? form.spotName?.(e.id) : undefined) ?? e.name ?? e.id ?? '?');
      return names.length
        ? `The bases go round in a circle: ${names.join(' → ')} → ${names[0]}. A spot price cannot be priced from itself; choose another base.`
        : 'The bases go round in a circle: a spot price cannot be priced from itself. Choose another base.';
    }
    case 'BaseNotDetermined':
      return `The point on ${date ?? 'a date'} has no base price: ${r.baseCurve ? nameOf(r.baseCurve) : 'the base spot price'} has no point around that date and does not hold its nearest point flat. Extend the base, or remove the point.`;
    case 'BasisAndPrice':
      return `The point on ${date ?? 'a date'} has both a price and a basis quote: keep one of them.`;
    default: {
      if (avg !== undefined) return `${capital(averageRef(avg, form.averages[avg], false))} is not accepted by the engine; see its message below.`;
      if (pointRow !== undefined) return `Point ${pointRow + 1} (${form.points[pointRow]?.date || 'no date'}) is not accepted by the engine; see its message below.`;
      if (r.field === 'rule') return 'The rule is not accepted by the engine; see its message below.';
      return 'The engine refused this spot price; see its message below.';
    }
  }
}

/** Where a spot refusal shows: point rows, average-quote cards, the rule, or the top. */
export function spotRefusalTargets(
  r: BuildRefusal | null,
  form: SpotRefusalForm,
): {
  pointNotes: Map<number, RowNote>;
  averageStates: Map<number, AverageRowState>;
  highlightedDates: Set<string>;
  /** Messages on basis quote rows (by index), and a message about the basis set-up. */
  basisNotes: Map<number, RowNote>;
  basisMessage?: string;
  ruleField: boolean;
  top: boolean;
  lead: string | null;
} {
  const pointNotes = new Map<number, RowNote>();
  const averageStates = new Map<number, AverageRowState>();
  const highlightedDates = new Set<string>();
  const basisNotes = new Map<number, RowNote>();
  if (!r) return { pointNotes, averageStates, highlightedDates, basisNotes, ruleField: false, top: false, lead: null };
  const lead = spotRefusalLead(r, form);
  const done = (top = false, ruleField = false, basisMessage?: string) => ({ pointNotes, averageStates, highlightedDates, basisNotes, basisMessage, ruleField, top, lead });

  // A base built for this spot refused: its rows are not this form's.
  if (r.commodityCurveRole === 'base' && r.reason !== 'BasisCycle') return done(false, false, lead);
  if (SPOT_BASIS_REASONS.has(r.reason) || r.field?.startsWith('basis')) {
    let row = basisQuoteRowOfField(r.field);
    if (row === undefined && r.date && form.basis) {
      const k = form.basis.quotes.findIndex(q => q.date === r.date);
      if (k >= 0) row = k;
    }
    if (row !== undefined) basisNotes.set(row, { tone: 'error', text: lead });
    const p = r.date ? form.points.findIndex(x => x.date === r.date) : -1;
    if (p >= 0) pointNotes.set(p, { tone: 'error', text: lead });
    return done(false, false, row === undefined && p < 0 ? lead : r.reason === 'BaseNotDetermined' ? lead : undefined);
  }

  if (r.reason === 'QuoteConflict' && r.averageQuote !== undefined) {
    averageStates.set(r.averageQuote, { conflict: { message: r.message, lead, implied: r.impliedValue, quoted: r.quotedValue, gap: r.gap } });
    for (const d of r.dependsOn) {
      if (d.date) highlightedDates.add(d.date);
      if (d.average_quote !== undefined && d.average_quote !== r.averageQuote) averageStates.set(d.average_quote, { ...(averageStates.get(d.average_quote) ?? {}), highlighted: true });
    }
    return done();
  }
  if (r.reason === 'RuleRequired') {
    for (const d of refusalDates(r)) highlightedDates.add(d);
    return done();
  }
  // A point named by date (DateOutsideRange, NotFinite) or by path.
  const byPath = pointRowOfField(r.field);
  const dateRow = r.date ? form.points.findIndex(p => p.date === r.date) : -1;
  const pointRow = byPath ?? (dateRow >= 0 ? dateRow : undefined);
  if (pointRow !== undefined) {
    pointNotes.set(pointRow, { tone: 'error', text: lead });
    return done();
  }
  const avgRow = averageRowOfField(r.field) ?? r.averageQuote;
  if (avgRow !== undefined) {
    averageStates.set(avgRow, { message: lead, engineMessage: r.message });
    return done();
  }
  if (r.reason === 'NoPricedPoint' || r.reason === 'FlatCannotResolve' || r.reason === 'SmoothNotUnique') {
    for (const d of refusalDates(r)) highlightedDates.add(d);
  }
  if (r.field === 'rule') return done(false, true);
  return done(true);
}
