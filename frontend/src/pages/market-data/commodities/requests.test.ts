// Request shapes of the build and price calls, and how a refused build is read
// and placed on the form (the portal reads the structured details only).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { readBuildRefusal } from '../../../lib/api/commodities';
import { refusalLead, refusalTargets } from './refusal';
import { averageFromApi } from './curveForm';
import { useLiveBuild } from './useLiveBuild';
import { blankSwapForm, priceRequest, tradeFromForm, setDirection } from '../../products/commodity-swaps/swapForm';

const post = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api/orchestrator', () => ({ orchestratorPost: post, orchestratorGet: vi.fn(), orchestratorPatch: vi.fn(), orchestratorDelete: vi.fn() }));

const CONFLICT = {
  error: 'curves[0].average_quotes[3]: conflicts with the other quotes: they imply 57.0246026561, it quotes 58, a gap of 0.975397343879 (it is determined by average_quotes[0], average_quotes[1], average_quotes[2])',
  code: 'commodity_curve_build_refused',
  request_id: 'r1',
  details: [
    {
      source: 'engine',
      reason: 'QuoteConflict',
      field: 'average_quotes[3]',
      average_quote: 3,
      implied_value: 57.02460265612104,
      quoted_value: 58,
      gap: 0.97539734387896,
      depends_on: [{ average_quote: 0 }, { month: '2027-01' }],
    },
  ],
};

describe('refused builds', () => {
  it('reads the structured QuoteConflict and places it on the quote row, highlighting what it depends on', () => {
    const r = readBuildRefusal(CONFLICT)!;
    expect(r).toMatchObject({ reason: 'QuoteConflict', averageQuote: 3, impliedValue: 57.02460265612104, quotedValue: 58, message: CONFLICT.error });
    const t = refusalTargets(r);
    expect(t.averageStates.get(3)?.conflict?.implied).toBe(57.02460265612104);
    expect(t.averageStates.get(0)?.highlighted).toBe(true);
    expect([...t.highlightedMonths]).toEqual(['2027-01']);
    expect(t.top).toBe(false);
  });
  it('RuleRequired lists the open months; a month field goes on its row; no field goes on top', () => {
    const rule = readBuildRefusal({ error: 'curves[0].rule is required', code: 'commodity_curve_build_refused', details: [{ reason: 'RuleRequired', field: 'rule', months: ['2027-02', '2027-03'] }] })!;
    expect(rule.months).toEqual(['2027-02', '2027-03']);
    expect(refusalTargets(rule).top).toBe(false);
    const month = readBuildRefusal({ error: 'm', code: 'commodity_curve_build_refused', details: [{ reason: 'MonthOutsideRange', field: 'contract.months[13]' }] })!;
    expect(refusalTargets(month).monthNotes.get(13)?.text).toMatch(/beyond the determined months/);
    const interp = readBuildRefusal({ error: 'i', code: 'commodity_curve_build_refused', details: [{ reason: 'InterpolationRequired', field: 'interpolation' }] })!;
    expect(refusalTargets(interp).settingsField).toBe('interpolation');
    const top = readBuildRefusal({ error: 't', code: 'commodity_curve_build_refused', details: [{ reason: 'InvalidInput' }] })!;
    expect(refusalTargets(top).top).toBe(true);
    expect(readBuildRefusal({ error: 'x', code: 'validation_error' })).toBeNull();
  });
});

describe('refusal lead lines (no index paths, rows by label, 1-based)', () => {
  const once = (start: string, end: string, price: number) => averageFromApi({ price, periods: { start_date: start, end_date: end, frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 });
  const averages = [
    once('2027-01-01', '2027-01-31', 50),
    once('2027-02-01', '2027-02-28', 52),
    averageFromApi({ price: 53, periods: { start_date: '2027-01-01', end_date: '2027-03-31', frequency: 'Monthly' }, nearby: 1, roll_days_before_expiry: 0 }),
    once('2027-03-01', '2027-03-31', 58),
  ];
  const months = [{ month: '2027-01', last_trade_date: '2027-01-29', price: null }];
  it('QuoteConflict names the quote and what it is determined by', () => {
    const r = readBuildRefusal({ ...CONFLICT, details: [{ ...CONFLICT.details[0], depends_on: [{ average_quote: 0 }, { average_quote: 1 }, { average_quote: 2 }] }] })!;
    const lead = refusalLead(r, { averages, months });
    expect(lead).toBe('This quote (March 2027, 58) disagrees with the others: January 2027, February 2027 and Q1 2027 already imply 57.0246. Gap 0.9754.');
    expect(lead).not.toMatch(/\[|curves/);
    const t = refusalTargets(r, { averages, months });
    expect(t.averageStates.get(3)?.conflict?.lead).toBe(lead);
    expect(t.averageStates.get(3)?.conflict?.message).toBe(CONFLICT.error);
  });
  it('other reasons speak in months and numbered rows', () => {
    const lead = (reason: string, extra: Record<string, unknown>) =>
      refusalLead(readBuildRefusal({ error: 'curves[0].x', code: 'commodity_curve_build_refused', details: [{ reason, ...extra }] })!, { averages, months });
    expect(lead('RuleRequired', { months: ['2027-02', '2027-03'] })).toBe('The quotes do not determine February 2027 and March 2027: choose how to set them (Flat or Smooth).');
    expect(lead('MonthOutsideRange', { months: ['2027-12'], field: 'contract.months[13]' })).toMatch(/^December 2027 lies beyond/);
    expect(lead('QuoteHasNoLiveMonth', { average_quote: 2, field: 'average_quotes[2]' })).toMatch(/^Average quote 3 \(Q1 2027, 53\)/);
    expect(lead('InvalidInput', { field: 'average_quotes[1]', average_quote: 1 })).toMatch(/^Average quote 2 \(February 2027\)/);
    expect(lead('InvalidInput', {})).not.toMatch(/\[/);
  });
});

describe('live build', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    post.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const body = { name: 'c', currency: 'USD', as_of_date: '2026-11-13', contract: { id: 'C', pricing_calendar: 'WeekendsOnly', months: [] } };
  const ok = { ok: true, data: { report: { status: 'Unique' } }, duration_ms: 3, requestId: 'q' };

  it('posts the inline body with details after the pause; only the last edit is sent', async () => {
    post.mockResolvedValue(ok);
    const { rerender, result } = renderHook(({ b, k }) => useLiveBuild(b as never, k), { initialProps: { b: body, k: '1' } });
    rerender({ b: { ...body, name: 'c2' }, k: '2' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/v1/commodity-curves/build', { commodity_curve: { ...body, name: 'c2' }, include_details: true }, expect.anything());
    expect(result.current.result).toEqual(ok.data);
  });

  it('an edited stored curve sends its id together with the edited body', async () => {
    post.mockResolvedValue(ok);
    renderHook(() => useLiveBuild(body as never, '1', 'curve-1'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(post).toHaveBeenCalledWith('/v1/commodity-curves/build', { commodity_curve: body, commodity_curve_id: 'curve-1', include_details: true }, expect.anything());
  });

  it('a RuleRequired refusal also builds Flat and Smooth and keeps the last good curve as stale', async () => {
    post.mockResolvedValueOnce(ok);
    const { rerender, result } = renderHook(({ b, k }) => useLiveBuild(b as never, k), { initialProps: { b: body, k: '1' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    post.mockImplementation(async (_p: string, req: { commodity_curve: { rule?: string } }) =>
      req.commodity_curve.rule
        ? { ok: true, data: { report: { status: 'Underdetermined', rule: req.commodity_curve.rule } }, duration_ms: 1 }
        : { ok: false, envelope: { error: 'rule', code: 'commodity_curve_build_refused', details: [{ reason: 'RuleRequired', months: ['2027-02'] }] }, httpStatus: 422, duration_ms: 1 },
    );
    rerender({ b: { ...body, name: 'd' }, k: '2' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(result.current.refusal?.reason).toBe('RuleRequired');
    expect(result.current.stale).toBe(true);
    expect(result.current.result).toEqual(ok.data);
    expect(result.current.ruleOptions?.map(o => o.rule)).toEqual(['Flat', 'Smooth']);
    expect(post.mock.calls.slice(-2).map(c => (c[1] as { commodity_curve: { rule: string } }).commodity_curve.rule)).toEqual(['Flat', 'Smooth']);
  });
});

describe('swap price request', () => {
  it('a saved, unchanged swap prices by id; otherwise the trade goes inline with its references by id', () => {
    let form = blankSwapForm('2026-11-13');
    form = { ...form, id: 'sw1', name: 'S' };
    form.legs[0] = { ...form.legs[0], fixedPrice: 60.5, discountCurveId: 'd1' };
    form.legs[1] = { ...form.legs[1], curveId: 'cc1', discountCurveId: 'd1' };
    expect(priceRequest(form, true, '2026-11-13')).toEqual({ commodity_swap_id: 'sw1', as_of: '2026-11-13', include_flows: true, include_build_details: true });
    const inline = priceRequest(form, false, '2026-11-13', true);
    expect(inline.include_observations).toBe(true);
    expect(inline.commodity_swap?.leg1).toMatchObject({ pay_receive: 'Pay', price_type: 'CommodityFixedPrice', price: { price: 60.5 }, discount_curve_id: 'd1' });
    expect(inline.commodity_swap?.leg2).toMatchObject({
      pay_receive: 'Receive',
      price_type: 'FuturesFloatingPrice',
      price: { commodity_curve_id: 'cc1', nearby: 1, roll_days_before_expiry: 0, spread: 0 },
      periods: { frequency: 'Monthly' },
      quantity: { value: 10000, basis: 'PerPeriod' },
    });
  });
  it('the other leg follows the direction', () => {
    const f = setDirection(blankSwapForm('2026-11-13'), 1, 'Pay');
    expect(f.legs.map(l => l.payReceive)).toEqual(['Receive', 'Pay']);
    expect(tradeFromForm(f).leg1.pay_receive).toBe('Receive');
  });
});
