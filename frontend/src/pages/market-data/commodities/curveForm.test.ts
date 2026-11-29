import { describe, expect, it } from 'vitest';
import {
  averageFromApi,
  averageToApi,
  blankCurveForm,
  buildBlocker,
  curveBodyFromForm,
  curveFormFromApi,
  generatedLastTradeDate,
  isExpired,
  isWeekendDate,
  mergePaste,
  needsPaymentTerms,
  parseMonthText,
  parseQuotePaste,
  periodLabel,
} from './curveForm';
import type { CommodityCurveResponse } from '../../../lib/api/commodities';

const HOLIDAYS = new Set(['2026-11-26', '2026-12-25', '2027-01-01', '2027-01-18', '2027-02-15']);
const pricingDay = (iso: string) => !isWeekendDate(iso) && !HOLIDAYS.has(iso);

describe('month generator', () => {
  it('N pricing days before day D of the month before delivery', () => {
    // 3 pricing days before 25 Nov 2026 (Wed): 24, 23, 20 (Fri) -> 2026-11-20 (the seeded example's date).
    expect(generatedLastTradeDate('2026-12', 3, 25, pricingDay)).toBe('2026-11-20');
    // 25 Dec is a holiday: anchor on the 24th, then 23, 22, 21 -> 2026-12-21 (the seeded example's date).
    expect(generatedLastTradeDate('2027-01', 3, 25, pricingDay)).toBe('2026-12-21');
    expect(generatedLastTradeDate('2027-03', 3, 25, pricingDay)).toBe('2027-02-22');
    // D beyond the month length is clamped (28 Feb 2027 is a Sunday: anchor Fri 26, one day before = 25).
    expect(generatedLastTradeDate('2027-03', 1, 31, pricingDay)).toBe('2027-02-25');
  });
});

describe('paste', () => {
  it('reads 3-column tab paste, 2-column price and date pastes, skips headers', () => {
    const r = parseQuotePaste('Month\tLTD\tPrice\n2027-01\t2026-12-21\t60.40\nFeb-27\t2027-01-20\t\nMar 2027,61.0\n2027-04;2027-03-22\njunk');
    expect(r.rows).toEqual([
      { month: '2027-01', last_trade_date: '2026-12-21', price: 60.4 },
      { month: '2027-02', last_trade_date: '2027-01-20', price: null },
      { month: '2027-03', price: 61 },
      { month: '2027-04', last_trade_date: '2027-03-22' },
    ]);
    expect(r.skipped.map(s => s.line)).toEqual([1, 6]);
  });
  it('thousands separators only in tab pastes', () => {
    expect(parseQuotePaste('2027-01\t2026-12-21\t1,060.5').rows[0].price).toBe(1060.5);
    expect(parseMonthText('01/2027')).toBe('2027-01');
  });
  it('merges by month: updates the given columns, adds new months sorted', () => {
    const res = mergePaste(
      [{ month: '2027-02', last_trade_date: '2027-01-20', price: null }],
      [{ month: '2027-02', price: 60.7 }, { month: '2027-01', price: 60.4 }],
    );
    expect(res.months).toEqual([
      { month: '2027-01', last_trade_date: '', price: 60.4 },
      { month: '2027-02', last_trade_date: '2027-01-20', price: 60.7 },
    ]);
    expect(res).toMatchObject({ added: 1, updated: 1, missingDates: ['2027-01'] });
  });
});

describe('average quotes', () => {
  it('month quote: one period, no payment terms sent', () => {
    const row = averageFromApi({ price: 50, periods: { start_date: '2027-01-01', end_date: '2027-01-31', frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 });
    expect(row.kind).toBe('month');
    expect(needsPaymentTerms(row)).toBe(false);
    expect(periodLabel(row)).toBe('Jan-27');
    expect(averageToApi(row)).toEqual({ price: 50, periods: { start_date: '2027-01-01', end_date: '2027-01-31', frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 });
  });
  it('quarter settled monthly: payment terms and the discount curve are sent', () => {
    const api = {
      price: 53,
      periods: { start_date: '2027-01-01', end_date: '2027-03-31', frequency: 'Monthly' as const },
      nearby: 1,
      roll_days_before_expiry: 0,
      quantity_basis: 'PerPeriod' as const,
      payment_calendar: 'UnitedStatesSettlement',
      payment_lag: 5,
      payment_convention: 'Following',
      discount_curve_id: 'disc-1',
    };
    const row = averageFromApi(api);
    expect(row.kind).toBe('quarter');
    expect(periodLabel(row)).toBe('Q1-27');
    expect(needsPaymentTerms(row)).toBe(true);
    expect(averageToApi(row)).toEqual(api);
  });
});

describe('form <-> API', () => {
  const row: CommodityCurveResponse = {
    id: 'c1',
    name: 'Crude',
    currency: 'USD',
    unit: 'bbl',
    as_of_date: '2026-11-13',
    created_at: '',
    updated_at: '',
    contract: {
      id: 'SYN_CL',
      pricing_calendar: 'WeekendsOnly',
      pricing_holidays: ['2026-11-26'],
      months: [
        { month: '2026-11', last_trade_date: '2026-10-20', price: null },
        { month: '2026-12', last_trade_date: '2026-11-20', price: 60 },
      ],
      fixings: [{ month: '2026-12', date: '2026-11-02', value: 59 }],
    },
    average_quotes: [],
    rule: null,
    interpolation: 'Linear',
    extrapolate_flat: false,
  };
  it('round-trips the body; an empty price is absent on the wire', () => {
    const body = curveBodyFromForm(curveFormFromApi(row));
    expect(body.contract.months[0]).toEqual({ month: '2026-11', last_trade_date: '2026-10-20' });
    expect(body.contract.months[1]).toEqual({ month: '2026-12', last_trade_date: '2026-11-20', price: 60 });
    expect(body).toMatchObject({ name: 'Crude', currency: 'USD', unit: 'bbl', rule: null, interpolation: 'Linear', extrapolate_flat: false, average_quotes: [] });
  });
  it('expired months are those whose last trade is before the as-of', () => {
    const f = curveFormFromApi(row);
    expect(f.months.map(m => isExpired(m, f.as_of_date))).toEqual([true, false]);
  });
  it('a form without months or a currency is not built', () => {
    expect(buildBlocker(blankCurveForm('2026-11-13'))).toMatch(/contract id/);
    expect(buildBlocker({ ...curveFormFromApi(row), currency: '' })).toMatch(/currency/);
    expect(buildBlocker(curveFormFromApi(row))).toBeNull();
  });
});
