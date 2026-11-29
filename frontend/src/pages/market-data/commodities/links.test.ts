// Linked prices (quote_id): the request shapes the curve page sends, the
// errors it reads, the naming rule and the "Link all months" helper.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { commoditySeriesId, readBuildRefusal, readQuoteResolutionFailure, sourceLabelOf } from '../../../lib/api/commodities';
import { ApiError } from '../../../lib/api/apiError';
import { prefillFromParams } from '../QuoteBook';
import type { CommodityCurveResponse } from '../../../lib/api/commodities';
import {
  applyAverageLinks,
  applyMonthLinks,
  averageFromApi,
  averageSeriesPeriod,
  blankAverage,
  buildBlocker,
  curveBodyFromForm,
  curveFormFromApi,
  mergePaste,
  proposeAverageLinks,
  proposeMonthLinks,
  type CommodityCurveForm,
} from './curveForm';
import { linkMaps } from './links';
import { missingText, newSeriesHref } from './LinkedPrice';
import { orderSeries } from './useCommoditySeries';
import { refusalLead } from './refusal';
import { formatCell } from './chartStyle';
import { buildStateLine, useLiveBuild } from './useLiveBuild';

const post = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api/orchestrator', () => ({ orchestratorPost: post, orchestratorGet: vi.fn(), orchestratorPatch: vi.fn(), orchestratorDelete: vi.fn() }));

const STORED: CommodityCurveResponse = {
  id: 'cc1',
  name: 'Gas',
  currency: 'USD',
  unit: 'MMBtu',
  as_of_date: '2026-11-13',
  contract: {
    id: 'SYN_GAS',
    pricing_calendar: 'WeekendsOnly',
    pricing_holidays: [],
    months: [
      { month: '2026-12', last_trade_date: '2026-12-31', quote_id: 'USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE' },
      { month: '2027-01', last_trade_date: '2027-01-29', price: 3.85 },
      { month: '2027-02', last_trade_date: '2027-02-26' },
    ],
    fixings: [],
  },
  average_quotes: [
    { quote_id: 'USD.COMMOD.SYN_GAS.AVG.2027Q2.PRICE', periods: { start_date: '2027-04-01', end_date: '2027-06-30', frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 },
    { price: 3.45, periods: { start_date: '2028-01-01', end_date: '2028-12-31', frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 },
  ],
  rule: 'Smooth',
  interpolation: 'Linear',
  extrapolate_flat: false,
  created_at: '',
  updated_at: '',
} as unknown as CommodityCurveResponse;

describe('quote_id round trip', () => {
  it('load keeps every link and the save / build body sends it back untouched, never with a price', () => {
    const form = curveFormFromApi(STORED);
    expect(form.months[0]).toMatchObject({ price: null, quoteId: 'USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE' });
    expect(form.months[1].quoteId).toBeUndefined();
    expect(form.averages[0]).toMatchObject({ price: null, quoteId: 'USD.COMMOD.SYN_GAS.AVG.2027Q2.PRICE' });
    const body = curveBodyFromForm(form);
    expect(body.contract.months).toEqual(STORED.contract.months);
    expect(body.average_quotes?.[0]).toEqual({ quote_id: 'USD.COMMOD.SYN_GAS.AVG.2027Q2.PRICE', periods: { start_date: '2027-04-01', end_date: '2027-06-30', frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 });
    expect(body.average_quotes?.[1]).toMatchObject({ price: 3.45 });
    expect(body.average_quotes?.[1]).not.toHaveProperty('quote_id');
    expect(buildBlocker(form)).toBeNull();
  });

  it('a row switched to a link but without a series is not sent yet', () => {
    const form = curveFormFromApi(STORED);
    const linking: CommodityCurveForm = { ...form, months: form.months.map((m, i) => (i === 2 ? { ...m, quoteId: '' } : m)) };
    expect(buildBlocker(linking)).toMatch(/2027-02: choose the series/);
    const avg: CommodityCurveForm = { ...form, averages: [{ ...form.averages[1], price: null, quoteId: '' }] };
    expect(buildBlocker(avg)).toMatch(/Average quote 1/);
  });

  it('paste gives typed values: a pasted price replaces the link, a pasted date keeps it', () => {
    const form = curveFormFromApi(STORED);
    const priced = mergePaste(form.months, [{ month: '2026-12', price: 3.7 }]).months;
    expect(priced[0]).toEqual({ month: '2026-12', last_trade_date: '2026-12-31', price: 3.7 });
    const dated = mergePaste(form.months, [{ month: '2026-12', last_trade_date: '2026-12-30' }]).months;
    expect(dated[0].quoteId).toBe('USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE');
  });
});

describe('naming rule and Link all months', () => {
  it('builds the documented ids', () => {
    expect(commoditySeriesId('usd', 'syn_cl', 'FUT', '2027-01')).toBe('USD.COMMOD.SYN_CL.FUT.2027-01.PRICE');
    expect(commoditySeriesId('USD', 'SYN GAS', 'FUT', '2027-01')).toBeNull();
    expect(commoditySeriesId('', 'X', 'FUT', '2027-01')).toBeNull();
    const q = (kind: 'month' | 'quarter' | 'year' | 'custom', startMonth: string) => ({ ...blankAverage(startMonth), kind });
    expect(averageSeriesPeriod(q('month', '2027-07'))).toBe('2027-07');
    expect(averageSeriesPeriod(q('quarter', '2027-07'))).toBe('2027Q3');
    expect(averageSeriesPeriod(q('year', '2028-01'))).toBe('2028');
    expect(averageSeriesPeriod(q('year', '2028-04'))).toBeNull();
    // Custom dates count when they are exactly a month, quarter, half or year.
    const custom = (startDate: string, endDate: string) => ({ ...blankAverage('2028-01'), kind: 'custom' as const, startDate, endDate });
    expect(averageSeriesPeriod(custom('2028-04-01', '2028-04-30'))).toBe('2028-04');
    expect(averageSeriesPeriod(custom('2028-07-01', '2028-12-31'))).toBe('2028H2');
    expect(averageSeriesPeriod(custom('2028-01-01', '2028-06-30'))).toBe('2028H1');
    expect(averageSeriesPeriod(custom('2028-02-01', '2028-07-31'))).toBeNull();
    expect(averageSeriesPeriod(custom('2028-01-10', '2028-02-20'))).toBeNull();
    expect(averageSeriesPeriod({ ...q('month', '2028-01'), explicitPeriods: [{ start_date: '2028-01-01', end_date: '2028-01-31' }] })).toBeNull();
  });

  it('proposes an id per live month, marks the existing ones and links only those', () => {
    const months = [
      { month: '2026-10', last_trade_date: '2026-10-20', price: 1 },
      { month: '2026-12', last_trade_date: '2026-12-31', price: 3.6 },
      { month: '2027-01', last_trade_date: '2027-01-29', price: null },
    ];
    const known = new Set(['USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE']);
    const proposals = proposeMonthLinks(months, '2026-11-13', m => commoditySeriesId('USD', 'SYN_GAS', 'FUT', m), known);
    expect(proposals.map(p => [p.month, p.exists])).toEqual([
      ['2026-12', true],
      ['2027-01', false],
    ]);
    const linked = applyMonthLinks(months, proposals);
    expect(linked[0]).toEqual(months[0]);
    expect(linked[1]).toEqual({ month: '2026-12', last_trade_date: '2026-12-31', price: null, quoteId: 'USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE' });
    expect(linked[2]).toEqual(months[2]);
  });

  it('proposes average-quote ids per period, skips custom periods and links only the existing ones', () => {
    const q = (kind: 'month' | 'quarter' | 'year' | 'custom', startMonth: string, extra = {}) => ({ ...blankAverage(startMonth), kind, ...extra });
    const averages = [q('quarter', '2027-04', { price: 2.95 }), q('year', '2028-01', { price: 3.29 }), q('custom', '2028-01', { startDate: '2028-01-10', endDate: '2028-02-20' })];
    const known = new Set(['USD.COMMOD.G.AVG.2027Q2.PRICE']);
    const proposals = proposeAverageLinks(averages, p => commoditySeriesId('USD', 'G', 'AVG', p), known);
    expect(proposals.map(p => [p.quoteId, p.exists, p.skipped ?? null])).toEqual([
      ['USD.COMMOD.G.AVG.2027Q2.PRICE', true, null],
      ['USD.COMMOD.G.AVG.2028.PRICE', false, null],
      [null, false, 'custom period'],
    ]);
    const linked = applyAverageLinks(averages, proposals);
    expect(linked[0]).toMatchObject({ price: null, quoteId: 'USD.COMMOD.G.AVG.2027Q2.PRICE' });
    expect(linked[1]).toEqual(averages[1]);
    expect(linked[2]).toEqual(averages[2]);
  });

  it('the create link prefills the Quote Book form; the Quote Book reads it', () => {
    const href = newSeriesHref('USD.COMMOD.G.FUT.2027-01.PRICE');
    expect(href).toBe('/quote-book?new=USD.COMMOD.G.FUT.2027-01.PRICE&asset_class=COMMOD&units=price&currency=USD');
    const form = prefillFromParams(new URLSearchParams(href.split('?')[1]))!;
    expect(form).toMatchObject({ canonical_id: 'USD.COMMOD.G.FUT.2027-01.PRICE', asset_class: 'COMMOD', units: 'price', currency: 'USD', family: '' });
    expect(prefillFromParams(new URLSearchParams('q=x'))).toBeNull();
  });

  it('orders the picker: same contract and currency first', () => {
    const o = (id: string, currency: string, contract: string) => ({ id, currency, contract, instrument: 'FUT', period: '' });
    const ordered = orderSeries([o('EUR.COMMOD.A.FUT.X.PRICE', 'EUR', 'A'), o('USD.COMMOD.B.FUT.X.PRICE', 'USD', 'B'), o('USD.COMMOD.A.FUT.X.PRICE', 'USD', 'A')], 'usd', 'a');
    expect(ordered.map(x => x.id)).toEqual(['USD.COMMOD.A.FUT.X.PRICE', 'EUR.COMMOD.A.FUT.X.PRICE', 'USD.COMMOD.B.FUT.X.PRICE']);
  });
});

const MISSING = {
  error: 'Market data has no value at 2026-11-13 for 2 linked price(s): ...',
  code: 'commodity_quote_resolution_failed',
  request_id: 'r9',
  details: [
    { canonical_id: 'USD.COMMOD.SYN_GAS.FUT.2027-01.PRICE', quote_id: 'USD.COMMOD.SYN_GAS.FUT.2027-01.PRICE', as_of: '2026-11-13', field: 'contract.months[1]', path: 'contract.months[1].quote_id', month: '2027-01' },
    { quote_id: 'USD.COMMOD.SYN_GAS.AVG.2028.PRICE', as_of: '2026-11-13', field: 'average_quotes[4]', path: 'average_quotes[4].quote_id', average_quote: 4, reason: 'stale', latest_as_of: '2026-10-01' },
  ],
};

describe('errors on linked rows', () => {
  it('reads one missing value per row, stale included, and puts it on its row', () => {
    const rows = readQuoteResolutionFailure(MISSING)!;
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ averageQuote: 4, reason: 'stale', latestAsOf: '2026-10-01' });
    const maps = linkMaps(null, rows);
    expect(missingText(maps.missing.get('contract.months[1]')!)).toBe('Market data has no value of USD.COMMOD.SYN_GAS.FUT.2027-01.PRICE at 2026-11-13.');
    expect(missingText(maps.missing.get('average_quotes[4]')!)).toMatch(/is from 2026-10-01, too old for 2026-11-13/);
    expect(readQuoteResolutionFailure({ error: 'x', code: 'commodity_curve_build_refused' })).toBeNull();
  });

  it('a refused build on a linked quote names the series read', () => {
    const r = readBuildRefusal({
      error: 'curves[0].average_quotes[1]: conflicts',
      code: 'commodity_curve_build_refused',
      details: [
        {
          reason: 'QuoteConflict',
          field: 'average_quotes[1]',
          implied_value: 3.8,
          quoted_value: 3.9,
          gap: 0.1,
          quote_id: 'USD.COMMOD.G.AVG.2028Q1.PRICE',
          resolved_value: 3.9,
          resolved_date: '2026-11-13',
          depends_on: [{ average_quote: 0, quote_id: 'USD.COMMOD.G.AVG.2028.PRICE' }],
        },
      ],
    })!;
    expect(r).toMatchObject({ quoteId: 'USD.COMMOD.G.AVG.2028Q1.PRICE', resolvedValue: 3.9, resolvedDate: '2026-11-13' });
    const averages = [
      averageFromApi({ quote_id: 'USD.COMMOD.G.AVG.2028.PRICE', periods: { start_date: '2028-01-01', end_date: '2028-12-31', frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 }),
      averageFromApi({ quote_id: 'USD.COMMOD.G.AVG.2028Q1.PRICE', periods: { start_date: '2028-01-01', end_date: '2028-03-31', frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 }),
    ];
    expect(refusalLead(r, { averages, months: [] })).toBe(
      'This quote (Q1 2028, 3.9 read from USD.COMMOD.G.AVG.2028Q1.PRICE on 2026-11-13) disagrees with the others: Cal 2028 (series USD.COMMOD.G.AVG.2028.PRICE) already imply 3.8. Gap 0.1.',
    );
  });

  it('the live build keeps the missing rows and can build the same draft again', async () => {
    vi.useFakeTimers();
    post.mockReset();
    post.mockResolvedValue({ ok: false, envelope: MISSING, httpStatus: 422, duration_ms: 2 });
    const body = { name: 'c', currency: 'USD', as_of_date: '2026-11-13', contract: { id: 'C', pricing_calendar: 'WeekendsOnly', months: [] } };
    const { result } = renderHook(() => useLiveBuild(body as never, 'k'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(result.current.missing).toHaveLength(2);
    expect(result.current.error?.code).toBe('commodity_quote_resolution_failed');
    post.mockResolvedValue({ ok: true, data: { report: { status: 'Unique' }, resolved_quotes: [] }, duration_ms: 1 });
    act(() => result.current.refresh());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(result.current.missing).toBeNull();
    vi.useRealTimers();
  });
});

describe('build panel header', () => {
  const base = { building: false, refusal: null, error: null, missing: null, durationMs: 12, result: null };
  it('says built only for a good build; refused / failed otherwise', () => {
    expect(buildStateLine(base, false)).toMatchObject({ state: 'built', text: 'Built in 12 ms' });
    expect(buildStateLine({ ...base, building: true }, false).state).toBe('building');
    expect(buildStateLine({ ...base, refusal: readBuildRefusal({ error: 'x', code: 'commodity_curve_build_refused', details: [{ reason: 'QuoteConflict' }] }) }, false)).toMatchObject({ state: 'refused', text: 'Refused by the engine (12 ms)' });
    expect(buildStateLine({ ...base, missing: [], error: new ApiError({ error: 'm', code: 'commodity_quote_resolution_failed' }) }, false).text).toMatch(/^Not built: market data missing/);
    expect(buildStateLine({ ...base, error: new ApiError({ error: 'e', code: 'engine_unavailable' }) }, false).text).toBe('Build failed (12 ms)');
    expect(buildStateLine(base, true).state).toBe('blocked');
  });
});

describe('source label', () => {
  it('shows the series label when the API gives one, never the raw source', () => {
    const q = { field: 'f', path: 'p', quote_id: 'Q', value: 1, date: '2026-11-13', source: 'manual' };
    expect(sourceLabelOf(q)).toBeNull();
    expect(sourceLabelOf({ ...q, source_label: 'synthetic' } as never)).toBe('synthetic');
    expect(sourceLabelOf({ ...q, source_label: null } as never)).toBeNull();
  });
});

describe('sensitivity cells', () => {
  it('0 and 1 read exactly; the rest three digits', () => {
    expect(formatCell(1e-15)).toBe('0');
    expect(formatCell(-1e-15)).toBe('0');
    expect(formatCell(0.9999999999999998)).toBe('1');
    expect(formatCell(-0.33851)).toBe('-0.339');
    expect(formatCell(1234.5)).toBe('1230');
  });
});

afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => post.mockReset());
