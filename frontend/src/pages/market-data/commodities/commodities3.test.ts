// Commodities .3 in the portal: spot price builds (points to be built,
// average quotes on the spot, "Use built points") and basis contracts (the
// basis block of a curve, its refusals). Request shapes are the stub contract
// of `lib/api/commodities.ts` (to be re-checked against the backend half).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCommoditySpotPrice, basisLabel, readBuildRefusal, type SpotBuildResponse } from '../../../lib/api/commodities';
import { averageFromApi, basisPriceClashes, blankCurveForm, buildBlocker, curveBodyFromForm, curveFormFromApi, type CommodityCurveForm } from './curveForm';
import { refusalTargets } from './refusal';
import { blankSpotForm, parseDatedPaste, spotBlocker, spotBodyFromForm, spotFormFromApi, spotNeedsBuild, spotReportAsCurveReport, withBuiltPoints, type SpotPriceForm } from './spotForm';
import { spotRefusalLead, spotRefusalTargets } from './spotRefusal';
import { reportSentence, sensitivityMatrix, isBasisReport } from './BuildReport';
import { basisStrip } from './CurveChart';
import { spotSegments } from './SpotBuildChart';

const post = vi.hoisted(() => vi.fn());
vi.mock('react-plotly.js', () => ({ default: () => null }));
vi.mock('../../../lib/api/orchestrator', () => ({ orchestratorPost: post, orchestratorGet: vi.fn(), orchestratorPatch: vi.fn(), orchestratorDelete: vi.fn() }));

afterEach(() => {
  post.mockReset();
});

const quarter = (price: number) => averageFromApi({ price, periods: { start_date: '2027-01-01', end_date: '2027-03-31', frequency: 'Monthly' }, nearby: 1, roll_days_before_expiry: 0, quantity_basis: 'PerPeriod', payment_calendar: 'UnitedStatesSettlement', payment_lag: 5, payment_convention: 'Following', discount_curve_id: 'disc-1' });

function spot(): SpotPriceForm {
  return {
    ...blankSpotForm('2026-11-13'),
    name: 'Example spot',
    interpolation: 'BackwardFlat',
    points: [
      { date: '2026-12-31', price: 60.4 },
      { date: '2027-01-31', price: null },
      { date: '2027-02-28', price: null },
      { date: '2027-03-31', price: null },
    ],
    averages: [quarter(61)],
    rule: 'Flat',
  };
}

describe('spot price form (.3 build inputs)', () => {
  it('sends empty points without a price, average quotes without nearby / roll, and the rule', () => {
    const body = spotBodyFromForm(spot());
    expect(body.points).toEqual([{ date: '2026-12-31', price: 60.4 }, { date: '2027-01-31' }, { date: '2027-02-28' }, { date: '2027-03-31' }]);
    expect(body.rule).toBe('Flat');
    expect(body.average_quotes).toHaveLength(1);
    const q = body.average_quotes![0] as Record<string, unknown>;
    expect(q).not.toHaveProperty('nearby');
    expect(q).not.toHaveProperty('roll_days_before_expiry');
    expect(q).toMatchObject({ price: 61, periods: { start_date: '2027-01-01', end_date: '2027-03-31', frequency: 'Monthly' }, quantity_basis: 'PerPeriod', payment_lag: 5, discount_curve_id: 'disc-1' });
  });

  it('a plain spot (every point priced, no quote) keeps the old body and needs no build', () => {
    const plain: SpotPriceForm = { ...blankSpotForm('2026-11-13'), name: 'p', points: [{ date: '2027-01-15', price: 60 }] };
    const body = spotBodyFromForm(plain);
    expect(body).not.toHaveProperty('average_quotes');
    expect(body).not.toHaveProperty('rule');
    expect(spotNeedsBuild(plain)).toBe(false);
    expect(spotNeedsBuild(spot())).toBe(true);
    expect(spotNeedsBuild({ ...plain, points: [...plain.points, { date: '2027-02-15', price: null }] })).toBe(true);
  });

  it('reads the stored average quotes and rule back; validation allows empty prices but not duplicate dates', () => {
    const back = spotFormFromApi({
      id: 's1', name: 'x', currency: 'USD', unit: 'bbl', as_of_date: '2026-11-13', pricing_calendar: 'WeekendsOnly', interpolation: 'BackwardFlat', extrapolate_flat: false,
      points: [{ date: '2027-01-31' }], average_quotes: [{ price: 61, periods: { start_date: '2027-01-01', end_date: '2027-01-31', frequency: 'Once' } }], rule: 'Smooth',
      created_at: '', updated_at: '',
    } as never);
    expect(back.points).toEqual([{ date: '2027-01-31', price: null }]);
    expect(back.averages[0]).toMatchObject({ kind: 'month', startMonth: '2027-01', price: 61 });
    expect(back.rule).toBe('Smooth');
    expect(spotBlocker(spot())).toBeNull();
    const dup = { ...spot(), points: [{ date: '2027-01-31', price: null }, { date: '2027-01-31', price: 1 }] };
    expect(spotBlocker(dup)).toMatch(/listed twice/);
    expect(spotBlocker({ ...spot(), points: [{ date: '', price: 1 }] })).toMatch(/enter the date/);
  });

  it('pasted points: a date alone or an empty price is a point to be built', () => {
    const p = parseDatedPaste('2027-01-31\t\n2027-02-28\n2027-03-31, 61.5\nheader\n', true);
    expect(p.rows).toEqual([{ date: '2027-01-31', value: null }, { date: '2027-02-28', value: null }, { date: '2027-03-31', value: 61.5 }]);
    expect(p.skipped).toEqual([4]);
    // Without allowEmpty (fixings) an empty value is not accepted.
    expect(parseDatedPaste('2027-02-28', false).rows).toEqual([]);
  });

  const BUILT: SpotBuildResponse = {
    request_id: 'r', name: 'Example spot', currency: 'USD', unit: 'bbl', as_of_date: '2026-11-13',
    spot: { id: 'Example spot', pricing_calendar: 'WeekendsOnly', interpolation: 'Linear', points: [{ date: '2026-12-31', price: 60.4 }, { date: '2027-01-31', price: 61.2 }, { date: '2027-02-28', price: 61.2 }, { date: '2027-03-31', price: 61.2 }] },
    report: {
      status: 'Underdetermined', rule: 'Flat', unknowns: 4, equations: 2, rank: 2, max_repricing_difference: 0, max_sensitivity: 1,
      points: [
        { date: '2026-12-31', price: 60.4, source: 'Quoted' },
        { date: '2027-01-31', price: 61.2, source: 'Assumed', sensitivities: [{ average_quote: 0, value: 1 }, { date: '2026-12-31', value: 0 }] },
        { date: '2027-02-28', price: 61.2, source: 'Assumed' },
        { date: '2027-03-31', price: 61.2, source: 'Assumed' },
      ],
      average_quotes: [{ repriced: 61, difference: 0, status: 'Used', weights: [{ date: '2027-01-31', weight: 0.33 }, { date: '2027-03-31', weight: 0.33 }] }],
    },
  };

  it('"Use built points" fills the empty points by date and keeps the quotes', () => {
    const { form, filled } = withBuiltPoints(spot(), BUILT);
    expect(filled).toBe(3);
    expect(form.points.map(p => p.price)).toEqual([60.4, 61.2, 61.2, 61.2]);
    expect(form.averages).toHaveLength(1);
    expect(spotNeedsBuild(form)).toBe(true); // the quotes stay: rebuilt they reprice as redundant
  });

  it('the spot report reads as a curve report (points by date) for the report panel and the heatmap', () => {
    const r = spotReportAsCurveReport(BUILT.report);
    expect(reportSentence(r, 'point')).toBe('2 quotes, 1 point determined, 3 points set by the rule (Flat)');
    const m = sensitivityMatrix(r, spot().averages, 'point');
    expect(m.rows).toEqual(['2027-01-31']);
    expect(m.cols[0]).toMatch(/^Avg 1/);
    expect(m.cols[1]).toBe('2026-12-31 price');
    expect(r.average_quotes![0].weights![0]).toEqual({ month: '2027-01-31', weight: 0.33 });
    expect(spotSegments(BUILT, spot().averages)[0]).toMatchObject({ x0: '2027-01-31', x1: '2027-03-31', quoted: 61 });
  });

  it('builds a spot inline on the curve build route with details', async () => {
    post.mockResolvedValue({ ok: true, data: BUILT, duration_ms: 3 });
    await buildCommoditySpotPrice({ commodity_spot_price: spotBodyFromForm(spot()), include_details: true });
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/v1/commodity-curves/build');
    expect(body.include_details).toBe(true);
    expect(body.commodity_spot_price.points[1]).toEqual({ date: '2027-01-31' });
    expect(body).not.toHaveProperty('commodity_curve');
  });
});

describe('spot refusals', () => {
  const env = (detail: Record<string, unknown>, error = 'engine sentence') => readBuildRefusal({ error, code: 'commodity_curve_build_refused', details: [detail] })!;

  it('DateOutsideRange on a point goes on that point row (by date)', () => {
    const r = env({ reason: 'DateOutsideRange', date: '2027-03-31' });
    expect(r.date).toBe('2027-03-31');
    const t = spotRefusalTargets(r, spot());
    expect(t.pointNotes.get(3)?.text).toMatch(/2027-03-31 lies outside the determined points/);
    expect(t.top).toBe(false);
  });

  it('DateOutsideRange on a pricing day an average quote reads goes on the quote', () => {
    const r = env({ reason: 'DateOutsideRange', date: '2027-01-04', average_quote: 0, field: 'average_quotes[0]' });
    const t = spotRefusalTargets(r, spot());
    expect(t.pointNotes.size).toBe(0);
    expect(t.averageStates.get(0)?.message).toMatch(/reads the spot on 2027-01-04/);
  });

  it('a conflict highlights the points it depends on (depends_on {date})', () => {
    const r = env({ reason: 'QuoteConflict', field: 'average_quotes[0]', average_quote: 0, implied_value: 60.9, quoted_value: 61, gap: 0.1, depends_on: [{ date: '2026-12-31' }] });
    expect(r.dependsOn[0].date).toBe('2026-12-31');
    const t = spotRefusalTargets(r, spot());
    expect(t.averageStates.get(0)?.conflict?.implied).toBe(60.9);
    expect([...t.highlightedDates]).toEqual(['2026-12-31']);
    expect(spotRefusalLead(r, spot())).toMatch(/the 2026-12-31 price already imply 60.9/);
  });

  it('RuleRequired and NoPricedPoint name the dates; a point path (spot.points[i]) goes on the row', () => {
    const rr = env({ reason: 'RuleRequired', field: 'rule', dates: ['2027-01-31', '2027-02-28'] });
    expect(spotRefusalLead(rr, spot())).toMatch(/points on 2027-01-31 and 2027-02-28/);
    expect([...spotRefusalTargets(rr, spot()).highlightedDates]).toEqual(['2027-01-31', '2027-02-28']);
    const np = env({ reason: 'NoPricedPoint', dates: ['2027-01-31'] });
    expect(spotRefusalTargets(np, spot()).top).toBe(true);
    const bad = env({ reason: 'InvalidInput', field: 'spot.points[2].date' });
    expect(spotRefusalTargets(bad, spot()).pointNotes.get(2)?.text).toMatch(/Point 3/);
  });
});

// ---------------------------------------------------------------------------
// Basis contracts
// ---------------------------------------------------------------------------

function basisCurve(): CommodityCurveForm {
  return {
    ...blankCurveForm('2026-11-13'),
    id: 'bas-1',
    name: 'Example basis',
    contractId: 'SYN_BAS',
    months: [
      { month: '2026-12', last_trade_date: '2026-11-24', price: null },
      { month: '2027-01', last_trade_date: '2026-12-23', price: null },
      { month: '2027-02', last_trade_date: '2027-01-22', price: null },
      { month: '2027-03', last_trade_date: '2027-02-24', price: null },
    ],
    interpolation: 'Linear',
    extrapolateFlat: true,
    basis: { enabled: true, baseCurveId: 'cl-1', mode: 'SameMonth', offset: 0, nearby: 1, rollDays: 0, quotes: [{ month: '2027-01', value: 0.75 }, { month: '2027-03', value: 0.72 }] },
  };
}

describe('basis contracts on the curve form', () => {
  it('SameMonth sends the offset, MonthAverage the nearby and roll', () => {
    expect(curveBodyFromForm(basisCurve())).toMatchObject({
      basis: { base_commodity_curve_id: 'cl-1', base_price: 'SameMonth', base_month_offset: 0, quotes: [{ month: '2027-01', value: 0.75 }, { month: '2027-03', value: 0.72 }] },
    });
    const avg = { ...basisCurve(), basis: { ...basisCurve().basis, mode: 'MonthAverage' as const, nearby: 2, rollDays: 1 } };
    const b = curveBodyFromForm(avg).basis as unknown as Record<string, unknown>;
    expect(b).toMatchObject({ base_price: 'MonthAverage', base_nearby: 2, base_roll_days_before_expiry: 1 });
    expect(b).not.toHaveProperty('base_month_offset');
  });

  it('a plain curve omits basis; turning a stored basis off sends basis: null', () => {
    const plain = { ...basisCurve(), basis: { ...basisCurve().basis, enabled: false } };
    expect(curveBodyFromForm(plain)).not.toHaveProperty('basis');
    expect(curveBodyFromForm({ ...plain, hadBasis: true }).basis).toBeNull();
  });

  it('reads basis back from the stored row', () => {
    const row = { ...curveBodyFromForm(basisCurve()), id: 'bas-1', created_at: '', updated_at: '' };
    const f = curveFormFromApi(row as never);
    expect(f.basis).toMatchObject({ enabled: true, baseCurveId: 'cl-1', mode: 'SameMonth', offset: 0 });
    expect(f.hadBasis).toBe(true);
    expect(curveFormFromApi({ ...row, basis: undefined } as never).basis.enabled).toBe(false);
  });

  it('blocks a build without base, with itself as base, or with incomplete quotes; flags price + basis clashes', () => {
    expect(buildBlocker(basisCurve())).toBeNull();
    expect(buildBlocker({ ...basisCurve(), basis: { ...basisCurve().basis, baseCurveId: '' } })).toMatch(/choose the base/);
    expect(buildBlocker({ ...basisCurve(), basis: { ...basisCurve().basis, baseCurveId: 'bas-1' } })).toMatch(/own base/);
    expect(buildBlocker({ ...basisCurve(), basis: { ...basisCurve().basis, quotes: [{ month: '2027-01', value: null }] } })).toMatch(/Basis quote 1/);
    const clash = { ...basisCurve(), months: basisCurve().months.map(m => (m.month === '2027-01' ? { ...m, price: 61 } : m)) };
    expect(basisPriceClashes(clash)).toEqual(['2027-01']);
  });

  it('labels a basis curve in lists and pickers', () => {
    const byId = new Map([['cl-1', { name: 'Example · SYN_CL' }]]);
    expect(basisLabel(curveBodyFromForm(basisCurve()), byId)).toBe('basis to Example · SYN_CL');
    expect(basisLabel({ contract: {} }, byId)).toBeNull();
  });
});

describe('basis refusals', () => {
  const env = (detail: Record<string, unknown>, error = 'engine sentence') => readBuildRefusal({ error, code: 'commodity_curve_build_refused', details: [detail] })!;
  const names = (ref: string) => ({ 'cl-1': 'SYN_CL futures', 'bas-1': 'Example basis', 'bas-2': 'Other basis' } as Record<string, string>)[ref] ?? ref;

  it('BasisCycle names the curves in a circle, on the basis card', () => {
    // The backend's shape: `cycle` = [{name, id}] in the engine's order, positions apart; the base by id and name.
    const r = env({
      reason: 'BasisCycle', field: 'basis.base_commodity_curve_id', commodity_curve_role: 'base',
      cycle: [{ name: 'Example basis (old name)', id: 'bas-1' }, { name: 'Other basis', id: 'bas-2' }], cycle_positions: [0, 1],
      base_commodity_curve: 'bas-2', base_commodity_curve_id: 'bas-2', base_curve_name: 'Other basis',
    });
    expect(r.cycle).toEqual([{ name: 'Example basis (old name)', id: 'bas-1' }, { name: 'Other basis', id: 'bas-2' }]);
    expect(r.baseCurve).toBe('bas-2');
    expect(r.baseCurveName).toBe('Other basis');
    const t = refusalTargets(r, { ...basisCurve(), curveName: names });
    expect(t.basisMessage).toBe('The bases go round in a circle: Example basis → Other basis → Example basis. A contract cannot be priced from itself; choose another base.');
    expect(t.top).toBe(false);
  });

  it('a cycle entry without an id (inline curve) is named by its name', () => {
    const r = env({ reason: 'BasisCycle', cycle: [{ name: 'draft' }, { name: 'Other basis', id: 'bas-2' }] });
    expect(refusalTargets(r, { ...basisCurve(), curveName: names }).basisMessage).toMatch(/draft → Other basis → draft/);
  });

  it('a refusal about the base (commodity_curve_role base) is not put on this curve\'s rows', () => {
    const r = env({ reason: 'QuoteConflict', field: 'average_quotes[0]', average_quote: 0, commodity_curve: 'SYN_CL futures', commodity_curve_id: 'cl-1', commodity_curve_role: 'base' });
    const t = refusalTargets(r, { ...basisCurve(), curveName: names });
    expect(t.averageStates.size).toBe(0);
    expect(t.monthNotes.size).toBe(0);
    expect(t.basisMessage).toMatch(/The base contract SYN_CL futures cannot be built \(QuoteConflict\)/);
  });

  it('BasisAndPrice goes on the basis quote row and the month row', () => {
    const r = env({ reason: 'BasisAndPrice', month: '2027-03' });
    const t = refusalTargets(r, basisCurve());
    expect(t.basisNotes.get(1)?.text).toMatch(/March 2027 has both a futures price and a basis quote/);
    expect(t.monthNotes.get(3)?.text).toMatch(/March 2027/);
    expect(t.basisMessage).toBeUndefined();
  });

  it('a basis.quotes[i] path places the note on that row; BasisOnExpiredMonth says to remove it', () => {
    const r = env({ reason: 'BasisOnExpiredMonth', field: 'basis.quotes[0]', month: '2026-12' });
    expect(refusalTargets(r, basisCurve()).basisNotes.get(0)?.text).toMatch(/December 2026 has expired/);
  });

  it('BaseNotDetermined names the base month and base, on the month row and the card', () => {
    const r = env({ reason: 'BaseNotDetermined', month: '2027-02', base_month: '2027-01', base_commodity_curve_id: 'cl-1' });
    const t = refusalTargets(r, { ...basisCurve(), curveName: names });
    expect(t.monthNotes.get(2)?.text).toMatch(/February 2027 has no base price: January 2027 of SYN_CL futures/);
    expect(t.basisMessage).toMatch(/no base price/);
  });

  it('UnknownBase and BaseNotContract are plain words on the card', () => {
    expect(refusalTargets(env({ reason: 'UnknownBase', field: 'basis.base_commodity_curve_id', base_commodity_curve_id: 'gone' }), basisCurve()).basisMessage).toMatch(/cannot be found/);
    expect(refusalTargets(env({ reason: 'BaseNotContract', field: 'basis.base_commodity_curve_id' }), basisCurve()).basisMessage).toMatch(/one futures contract/);
  });
});

describe('basis report and chart data', () => {
  const result = {
    request_id: 'r', name: 'b', currency: 'USD', unit: 'bbl', as_of_date: '2026-11-13',
    contract: { id: 'SYN_BAS', pricing_calendar: 'WeekendsOnly', months: basisCurve().months.map(m => ({ month: m.month, last_trade_date: m.last_trade_date, price: 61 })) },
    report: {
      status: 'Unique', unknowns: 3, equations: 3, rank: 3, max_repricing_difference: 0,
      months: [
        { month: '2027-01', price: 61.15, source: 'Basis', base_price: 60.4, basis: 0.75 },
        { month: '2027-02', price: 61.435, source: 'Interpolated', base_price: 60.7, basis: 0.735 },
        { month: '2027-03', price: 61.72, source: 'Basis', base_price: 61, basis: 0.72 },
      ],
    },
  };
  it('the base strip and basis bars come from the report months', () => {
    expect(basisStrip(result as never)).toEqual([
      { month: '2027-01', date: '2026-12-23', base: 60.4, basis: 0.75 },
      { month: '2027-02', date: '2027-01-22', base: 60.7, basis: 0.735 },
      { month: '2027-03', date: '2027-02-24', base: 61, basis: 0.72 },
    ]);
    expect(isBasisReport(result.report as never)).toBe(true);
    expect(reportSentence(result.report as never)).toBe('3 quotes, 2 months determined (2 from basis quotes), 1 month filled');
  });
});
