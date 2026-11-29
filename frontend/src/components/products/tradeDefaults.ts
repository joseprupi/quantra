/**
 * Coherent defaults for new trades: dates derived from the As-Of on business
 * days, and leg conventions derived from the selected index, so a New form
 * never mixes an index of one currency with the calendar of another.
 */

import type { StoredIndexSpec } from '../../lib/storage/indices';

function parse(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Saturday or Sunday (calendar holidays are left to the schedule conventions). */
export function isWeekend(date: string): boolean {
  const day = parse(date).getUTCDay();
  return day === 0 || day === 6;
}

/** `date` moved forward to a weekday (unchanged when it already is one). */
export function nextWeekday(date: string): string {
  const d = parse(date);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return fmt(d);
}

/** `date` plus `n` weekdays. */
export function addWeekdays(date: string, n: number): string {
  const d = parse(date);
  let left = n;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) left -= 1;
  }
  return fmt(d);
}

/** `date` plus a whole number of months (end of month clamps: 31 Jan + 1M = 28/29 Feb). */
export function addMonths(date: string, months: number): string {
  const d = parse(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fmt(d);
}

export function addYears(date: string, years: number): string {
  return addMonths(date, years * 12);
}

/** Spot date: As-Of plus `lag` weekdays (2 for most rates products). */
export function spotDate(asOf: string, lag = 2): string {
  return addWeekdays(nextWeekday(asOf), lag);
}

/** Whole years between two dates when the gap is an exact number of years, else null. */
export function wholeYearsBetween(start: string, end: string): number | null {
  for (let y = 1; y <= 60; y += 1) {
    if (addYears(start, y) === end) return y;
  }
  return null;
}

/** The standard tenors offered next to a maturity date. */
export const TENOR_YEARS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30, 40, 50];

export function isOvernightIndex(spec: Pick<StoredIndexSpec, 'type'> | null | undefined): boolean {
  return spec?.type === 'Overnight';
}

/** Payment frequency of a floating leg on an IBOR index of this tenor. */
export function frequencyForTenor(n?: number, unit?: string): string | null {
  if (!n || !unit) return null;
  const months = unit.startsWith('Month') ? n : unit.startsWith('Year') ? n * 12 : null;
  if (months === 1) return 'Monthly';
  if (months === 3) return 'Quarterly';
  if (months === 6) return 'Semiannual';
  if (months === 12) return 'Annual';
  return null;
}

export interface SwapConventions {
  currency: string;
  calendar: string;
  fixedFrequency: string;
  fixedDayCounter: string;
  floatFrequency: string;
  floatDayCounter: string;
  paymentConvention: string;
}

/**
 * Market-standard conventions of a vanilla swap on `index`:
 * - overnight index (SOFR, SONIA, ESTR): both legs annual, fixed leg on the
 *   index day count;
 * - IBOR: fixed leg annual 30/360 (EUR), semiannual 30/360 (USD) or
 *   semiannual Act/365F (GBP); floating leg on the index tenor and day count.
 */
export function swapConventionsForIndex(index: StoredIndexSpec): SwapConventions {
  const currency = index.currency || 'EUR';
  const calendar = index.calendar || 'TARGET';
  const paymentConvention = index.business_day_convention || 'ModifiedFollowing';
  if (isOvernightIndex(index)) {
    return {
      currency,
      calendar,
      fixedFrequency: 'Annual',
      fixedDayCounter: index.day_counter || 'Actual360',
      floatFrequency: 'Annual',
      floatDayCounter: index.day_counter || 'Actual360',
      paymentConvention,
    };
  }
  const fixed =
    currency === 'USD'
      ? { fixedFrequency: 'Semiannual', fixedDayCounter: 'Thirty360' }
      : currency === 'GBP'
        ? { fixedFrequency: 'Semiannual', fixedDayCounter: 'Actual365Fixed' }
        : { fixedFrequency: 'Annual', fixedDayCounter: 'Thirty360' };
  return {
    currency,
    calendar,
    ...fixed,
    floatFrequency: frequencyForTenor(index.tenor_number, index.tenor_time_unit) || 'Semiannual',
    floatDayCounter: index.day_counter || 'Actual360',
    paymentConvention,
  };
}

/**
 * The index a new trade should start on: one in the currency of the selected
 * discount curve when there is one (IBOR first, then overnight), else the
 * first IBOR, else the first rate index.
 */
export function defaultRateIndex(
  indices: StoredIndexSpec[],
  currency?: string | null,
): StoredIndexSpec | null {
  const rate = indices.filter(i => i.type === 'IBOR' || i.type === 'Overnight');
  const inCcy = currency ? rate.filter(i => i.currency === currency) : [];
  const pool = inCcy.length > 0 ? inCcy : rate;
  return pool.find(i => i.type === 'IBOR') ?? pool[0] ?? null;
}
