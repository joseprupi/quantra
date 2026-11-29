// Commodities .4 in the portal: the one field-path parser (platform fields and
// the engine's plain paths), swap refusals on the right leg, common pricing and
// one price per period on the swap form, spread quotes ("versus base"), basis
// spot prices, the curve column of a basis build's sensitivities, quote deltas
// and the build summaries of a price. Request shapes are the stub contract of
// `lib/api/commodities.ts` (to be re-checked against the backend half).
import { describe, expect, it, vi } from 'vitest';
import {
  curveBuildCards,
  groupQuoteDeltas,
  parseFieldPath,
  quoteDeltaLabel,
  quoteDeltasOf,
  readBuildRefusal,
  readSwapRefusal,
  sensitivityCurve,
  swapRefusalLead,
  type CommoditySwapPriceResponse,
} from '../../../lib/api/commodities';
import type { ApiErrorEnvelope } from '../../../lib/api/types';
import { averageFromApi, averageToApi, blankAverage, blankCurveForm, buildBlocker, curveBodyFromForm, type CommodityCurveForm } from './curveForm';
import { sensitivityMatrix } from './BuildReport';
import { blankSpotForm, spotBasisClashes, spotBlocker, spotBodyFromForm, spotFormFromApi, spotNeedsBuild, spotReportAsCurveReport, type SpotPriceForm } from './spotForm';
import { spotRefusalTargets } from './spotRefusal';
import { spotBasisPoints, spotSegments } from './SpotBuildChart';
import {
  blankLeg,
  blankSwapForm,
  commonPricingAvailability,
  legFromApi,
  legToApi,
  swapFormFromApi,
  swapProblems,
  tradeFromForm,
  type CommoditySwapForm,
} from '../../products/commodity-swaps/swapForm';

vi.mock('react-plotly.js', () => ({ default: () => null }));

const env = (code: string, error: string, details?: Record<string, unknown>[]): ApiErrorEnvelope => ({ code, error, request_id: 'r1', ...(details ? { details } : {}) }) as ApiErrorEnvelope;

describe('one field-path parser: platform fields and the engine plain paths (.4)', () => {
  it('reads platform body fields', () => {
    expect(parseFieldPath('contract.months[2].quote_id')).toMatchObject({ field: 'contract.months[2].quote_id', monthRow: 2 });
    expect(parseFieldPath('average_quotes[1]')).toMatchObject({ averageRow: 1 });
    expect(parseFieldPath('points[3]')).toMatchObject({ pointRow: 3 });
    expect(parseFieldPath('spot.points[3]')).toMatchObject({ field: 'points[3]', pointRow: 3 });
    expect(parseFieldPath('basis.quotes[0]')).toMatchObject({ basisQuoteRow: 0 });
    expect(parseFieldPath('leg2.periods[4]')).toMatchObject({ leg: 2, legPart: 'periods', periodRow: 4 });
    expect(parseFieldPath('leg1.price.contract_id')).toMatchObject({ leg: 1, legPart: 'price' });
    expect(parseFieldPath('')).toBeNull();
    expect(parseFieldPath(undefined)).toBeNull();
  });

  it('reads the engine curve-build paths (curves[i] / curve_builds[i] / contracts[i])', () => {
    expect(parseFieldPath('curves[0].contract.months[2].last_trade_date is required')).toMatchObject({ entry: 0, entryKind: 'curves', field: 'contract.months[2].last_trade_date', monthRow: 2 });
    expect(parseFieldPath('curves[0].contract.months[3].last_trade_date 2027-02-20 is not after 2027-02-22')).toMatchObject({ monthRow: 3 });
    expect(parseFieldPath('curves[1].average_quotes[1].periods[0] (2026-12-01 to 2026-12-31): commodity contract')).toMatchObject({
      entry: 1,
      averageRow: 1,
      periodDates: { start: '2026-12-01', end: '2026-12-31' },
    });
    expect(parseFieldPath('pricing.commodity.curve_builds[1].average_quotes[0]')).toMatchObject({ entryKind: 'curve_builds', entry: 1, averageRow: 0 });
    expect(parseFieldPath('pricing.commodity.contracts[0].months[3].last_trade_date ...')).toMatchObject({ entryKind: 'contracts', field: 'contract.months[3].last_trade_date', monthRow: 3 });
    expect(parseFieldPath('curves[0].spot.points[2]: outside')).toMatchObject({ field: 'points[2]', pointRow: 2 });
    expect(parseFieldPath('curves[0].basis.quotes[1]: month 2027-01 also has a price')).toMatchObject({ basisQuoteRow: 1 });
  });

  it('reads the engine swap paths, with the period dates of a refusal about the data read', () => {
    expect(parseFieldPath("swaps[0].commodity_swap.leg2.periods[0] (2026-11-01 to 2026-11-30): commodity contract 'SYN_CL': no fixing")).toMatchObject({
      swap: 0,
      leg: 2,
      legPart: 'periods',
      periodRow: 0,
      periodDates: { start: '2026-11-01', end: '2026-11-30' },
    });
    expect(parseFieldPath('swaps[1].commodity_swap.leg2.price.contract_id: commodity contract not found: SYN_X')).toMatchObject({ swap: 1, leg: 2, legPart: 'price' });
    expect(parseFieldPath('swaps[0].commodity_swap.common_pricing')).toMatchObject({ field: 'common_pricing' });
  });

  it('a refused build without a platform field reads the engine path (old `contract (\'SYN_CL\')` forms are gone)', () => {
    const r = readBuildRefusal(env('commodity_curve_build_refused', 'curves[0].average_quotes[2].quantity_basis is required', [{ source: 'engine', reason: 'InvalidInput', path: 'curves[0].average_quotes[2].quantity_basis' }]))!;
    expect(r.field).toBe('average_quotes[2].quantity_basis');
    expect(r.averageQuote).toBe(2);
    const m = readBuildRefusal(env('commodity_curve_build_refused', 'x', [{ reason: 'InvalidInput', field: 'contract.months[4]', path: 'curves[1].contract.months[4]' }]))!;
    expect(m.field).toBe('contract.months[4]'); // the platform field wins
  });
});

describe('swap refusals land on the leg (engine .4 details on every 400 / 404)', () => {
  const missing = env('commodity_swap_refused', "swaps[0].commodity_swap.leg2.periods[0] (2026-11-01 to 2026-11-30): commodity contract 'SYN_CL': no fixing of 2026-12 on pricing day 2026-11-05 (before the valuation date)", [
    {
      source: 'engine', reason: 'MissingFixing', swap: 0, path: 'swaps[0].commodity_swap.leg2.periods[0]', field: 'leg2.periods[0]',
      period_index: 0, period: { start_date: '2026-11-01', end_date: '2026-11-30' }, date: '2026-11-05', month: '2026-12', contract_id: 'SYN_CL',
    },
  ]);

  it('reads leg, period, its dates (period_index / period of the details) and the day', () => {
    const r = readSwapRefusal(missing)!;
    expect(r).toMatchObject({ reason: 'MissingFixing', leg: 2, legPart: 'periods', periodRow: 0, date: '2026-11-05', month: '2026-12', contractId: 'SYN_CL' });
    expect(r.periodDates).toEqual({ start: '2026-11-01', end: '2026-11-30' });
    expect(swapRefusalLead(r)).toBe('Leg 2, period 1 (2026-11-01 to 2026-11-30): no fixing of 2026-12 on 2026-11-05 (a pricing day before the valuation date). Add it to the commodity curve\'s fixings.');
  });

  it('never reads the sentence: no period dates without `period`, no target without details', () => {
    const r = readSwapRefusal(env('commodity_swap_refused', "swaps[0].commodity_swap.leg2.periods[4] (2027-05-01 to 2027-05-31): x", [{ reason: 'MonthNotListed', field: 'leg2.periods[4]' }]))!;
    expect(r).toMatchObject({ leg: 2, periodRow: 4 });
    expect(r.periodDates).toBeUndefined();
    expect(readSwapRefusal(env('commodity_swap_refused', 'swaps[0].commodity_swap.leg2.periods[4] (2027-05-01 to 2027-05-31): x'))).toBeNull();
  });

  it('nearby sent with one price per period lands on the leg price', () => {
    const r = readSwapRefusal(env('commodity_swap_refused', 'swaps[0].commodity_swap.leg2.price.nearby is not used when observation is OnePricePerPeriod', [{ source: 'engine', reason: 'InvalidInput', swap: 0, path: 'swaps[0].commodity_swap.leg2.price.nearby', field: 'leg2.price.nearby' }]))!;
    expect(r).toMatchObject({ leg: 2, legPart: 'price', field: 'leg2.price.nearby' });
    expect(r.periodRow).toBeUndefined();
  });

  it('a platform field works the same; common pricing refusals have no leg', () => {
    const r = readSwapRefusal(env('commodity_swap_refused', 'no common day', [{ reason: 'NoCommonPricingDay', field: 'leg1.periods[2]', period_index: 2 }]))!;
    expect(r).toMatchObject({ leg: 1, periodRow: 2, commonPricing: true });
    const c = readSwapRefusal(env('commodity_swap_refused', 'swaps[0].commodity_swap.common_pricing needs two floating legs (leg1 is fixed)', [{ reason: 'InvalidInput', path: 'swaps[0].commodity_swap.common_pricing', field: 'common_pricing' }]))!;
    expect(c).toMatchObject({ commonPricing: true });
    expect(c.leg).toBeUndefined();
  });

  it('common pricing refused with `leg` in the details lands on that leg, not above the legs', () => {
    const r = readSwapRefusal(env('commodity_swap_refused', 'no common day', [{ reason: 'NoCommonPricingDay', field: 'common_pricing', leg: 'leg2', period_index: 1 }]))!;
    expect(r).toMatchObject({ leg: 2, commonPricing: true, periodRow: 1 });
    expect(swapRefusalLead(r)).toBe('Leg 2, period 2 has no day on which both legs price: common pricing cannot be used for it.');
    const i = readSwapRefusal(env('commodity_swap_refused', 'x', [{ reason: 'InvalidInput', path: 'swaps[0].commodity_swap.common_pricing', field: 'common_pricing', leg: 'leg1' }]))!;
    expect(i).toMatchObject({ leg: 1, commonPricing: true });
    expect(swapRefusalLead(i)).toBe('Common pricing is not accepted for leg 1; see the engine message below.');
  });

  it('a later detail whose field is on a leg gives the leg', () => {
    const r = readSwapRefusal(env('commodity_swap_refused', 'x', [{ reason: 'InvalidInput', field: 'common_pricing' }, { field: 'leg1.price.calendar' }]))!;
    expect(r).toMatchObject({ leg: 1, commonPricing: true });
    const none = readSwapRefusal(env('commodity_swap_refused', 'x', [{ reason: 'InvalidInput', field: 'common_pricing' }]))!;
    expect(none.leg).toBeUndefined();
  });

  it('a month not listed names the month and the contract when the details carry them', () => {
    const r = readSwapRefusal(env('commodity_swap_refused', 'x', [{ reason: 'MonthNotListed', field: 'leg2.periods[4]', month: '2027-03', contract_id: 'SYN_BAS' }]))!;
    expect(swapRefusalLead(r)).toBe('Leg 2, period 5 needs March 2027, which SYN_BAS does not list. Add the month to the curve, or shorten the leg.');
    const byName = readSwapRefusal(env('commodity_swap_refused', 'x', [{ reason: 'MonthNotListed', field: 'leg1.periods[0]', month: '2027-03', curve_name: 'SYN_BAS built' }]))!;
    expect(swapRefusalLead(byName)).toContain('needs March 2027, which SYN_BAS built does not list.');
    const bare = readSwapRefusal(env('commodity_swap_refused', 'x', [{ reason: 'MonthNotListed', field: 'leg2.periods[4]' }]))!;
    expect(swapRefusalLead(bare)).toBe('Leg 2, period 5 needs a month that the contract does not list. Add the month to the curve, or shorten the leg.');
  });

  it('common pricing: leg_field puts the refusal on the exact field, leg_cause words the lead', () => {
    const f = readSwapRefusal(env('commodity_swap_refused', 'common_pricing needs two floating legs (leg1 is fixed)', [{ reason: 'InvalidInput', field: 'common_pricing', leg: 'leg1', leg_field: 'leg1.price_type', leg_cause: 'fixed' }]))!;
    expect(f).toMatchObject({ leg: 1, commonPricing: true, legField: 'price_type', legCause: 'fixed', legPart: undefined });
    expect(swapRefusalLead(f)).toBe('Leg 1 is a fixed price: common pricing needs two floating legs. Make it a futures or spot average, or turn common pricing off.');
    // leg_field alone (no `leg`) still names the leg.
    const o = readSwapRefusal(env('commodity_swap_refused', 'x', [{ reason: 'InvalidInput', field: 'common_pricing', leg_field: 'leg2.price.observation', leg_cause: 'one_price_per_period' }]))!;
    expect(o).toMatchObject({ leg: 2, legField: 'price.observation', legPart: 'price' });
    expect(swapRefusalLead(o)).toBe('Leg 2 reads one price per period: common pricing needs pricing days on both legs. Use a daily average, or turn common pricing off.');
  });

  it('a daily-average leg past the listing: pricing day, nearby and the last listed month', () => {
    const r = readSwapRefusal(env('commodity_swap_refused', 'x', [{ reason: 'MonthNotListed', field: 'leg2.periods[11]', date: '2027-10-15', nearby: 2, last_listed_month: '2027-10', contract_id: 'SYN_CL' }]))!;
    expect(r).toMatchObject({ leg: 2, nearby: 2, lastListedMonth: '2027-10', date: '2027-10-15' });
    expect(r.month).toBeUndefined();
    expect(swapRefusalLead(r)).toBe('Leg 2, period 12: pricing day 2027-10-15 needs nearby 2 after the last listed month October 2027 of SYN_CL. Add months to the curve, or shorten the leg.');
  });

  it('an error that names no swap field is not a swap refusal', () => {
    expect(readSwapRefusal(env('pricing_as_of_mismatch', 'The commodity curve is dated 2026-11-13'))).toBeNull();
  });
});

function floatingSwap(): CommoditySwapForm {
  const f = blankSwapForm('2026-11-13');
  return { ...f, legs: [{ ...blankLeg('Receive', 'futures', '2026-11-13'), curveId: 'c1', discountCurveId: 'd1' }, { ...blankLeg('Pay', 'spot', '2026-11-13'), spotId: 's1', spread: 0.25, discountCurveId: 'd1' }] };
}

describe('swap form: common pricing and one price per period', () => {
  it('common pricing needs two floating legs on a daily average', () => {
    expect(commonPricingAvailability(blankSwapForm('2026-11-13')).available).toBe(false);
    expect(commonPricingAvailability(blankSwapForm('2026-11-13')).reason).toMatch(/fixed leg/);
    const f = floatingSwap();
    expect(commonPricingAvailability(f)).toEqual({ available: true });
    const perPeriod = { ...f, legs: [{ ...f.legs[0], observation: 'OnePricePerPeriod' as const }, f.legs[1]] as CommoditySwapForm['legs'] };
    expect(commonPricingAvailability(perPeriod).reason).toMatch(/Leg 1 reads one price per period/);
  });

  it('sends common_pricing only when set and available; clears it on a row that had it', () => {
    const f = floatingSwap();
    expect('common_pricing' in tradeFromForm(f)).toBe(false);
    expect(tradeFromForm({ ...f, commonPricing: true })).toMatchObject({ common_pricing: true });
    // Ticked, then a leg turned fixed: not sent (the engine would refuse it).
    const fixed = { ...f, commonPricing: true, legs: [{ ...f.legs[0], priceKind: 'fixed' as const, fixedPrice: 60 }, f.legs[1]] as CommoditySwapForm['legs'] };
    expect('common_pricing' in tradeFromForm(fixed)).toBe(false);
    const stored = swapFormFromApi({ id: 'x', name: 'n', ...tradeFromForm({ ...f, commonPricing: true }) } as never);
    expect(stored).toMatchObject({ commonPricing: true, hadCommonPricing: true });
    expect(tradeFromForm({ ...stored, commonPricing: false })).toMatchObject({ common_pricing: false });
  });

  it('one price per period sends `observation` without nearby / roll, and reads back', () => {
    const leg = { ...blankLeg('Receive', 'futures', '2026-11-13'), curveId: 'avg-1', observation: 'OnePricePerPeriod' as const };
    const api = legToApi(leg);
    expect(api.price).toEqual({ commodity_curve_id: 'avg-1', observation: 'OnePricePerPeriod', spread: 0 });
    expect(legFromApi(api).observation).toBe('OnePricePerPeriod');
    // The daily average keeps the .3 body (no `observation` key).
    expect(legToApi({ ...leg, observation: 'DailyAverage' }).price).toEqual({ commodity_curve_id: 'avg-1', nearby: 1, roll_days_before_expiry: 0, spread: 0 });
  });

  it('per-pricing-day quantities are refused with one price per period, on either leg', () => {
    const f = floatingSwap();
    const legs = [{ ...f.legs[0], observation: 'OnePricePerPeriod' as const, quantityBasis: 'PerPricingDay' as const }, f.legs[1]] as CommoditySwapForm['legs'];
    expect(swapProblems({ ...f, legs })).toContain('Leg 1: one price per period has no pricing days to count; use a quantity per period.');
    const other = [{ ...f.legs[0], observation: 'OnePricePerPeriod' as const }, { ...f.legs[1], quantityBasis: 'PerPricingDay' as const }] as CommoditySwapForm['legs'];
    expect(swapProblems({ ...f, legs: other }).join(' ')).toMatch(/Leg 2: leg 1 reads one price per period/);
  });
});

function basisCurve(): CommodityCurveForm {
  return {
    ...blankCurveForm('2026-11-13'),
    name: 'SYN_BAS',
    contractId: 'SYN_BAS',
    months: [
      { month: '2027-01', last_trade_date: '2026-12-23', price: null },
      { month: '2027-02', last_trade_date: '2027-01-22', price: null },
      { month: '2027-03', last_trade_date: '2027-02-24', price: null },
    ],
    basis: { enabled: true, baseCurveId: 'cl-1', mode: 'SameMonth', offset: 0, nearby: 1, rollDays: 0, quotes: [{ month: '2027-01', value: 0.75 }] },
    averages: [{ ...blankAverage('2027-01'), kind: 'quarter', price: 0.8, versusBase: true, baseNearby: 1, baseRollDays: 0 }],
    rule: 'Smooth',
  };
}

describe('spread quotes versus the base (.4)', () => {
  it('a contract basis sends versus_base with the base nearby / roll', () => {
    const body = curveBodyFromForm(basisCurve());
    expect(body.average_quotes![0]).toMatchObject({ price: 0.8, versus_base: true, base_nearby: 1, base_roll_days_before_expiry: 0, nearby: 1, roll_days_before_expiry: 0 });
    expect(buildBlocker(basisCurve())).toBeNull();
  });

  it('reads back from a stored quote; a plain quote never sends the flag', () => {
    const row = averageFromApi({ price: 0.8, versus_base: true, base_nearby: 2, base_roll_days_before_expiry: 1, periods: { start_date: '2027-01-01', end_date: '2027-03-31', frequency: 'Once' }, nearby: 1, roll_days_before_expiry: 0 } as never);
    expect(row).toMatchObject({ versusBase: true, baseNearby: 2, baseRollDays: 1, kind: 'quarter' });
    expect('versus_base' in averageToApi(blankAverage('2027-01'), 'contract')).toBe(false);
    expect('versus_base' in averageToApi(row, null)).toBe(false);
  });

  it('a spread quote without a basis is blocked (it would be sent as an outright price)', () => {
    const f = { ...basisCurve(), basis: { ...basisCurve().basis, enabled: false } };
    expect(buildBlocker(f)).toBe('Average quote 1 is a spread to the base: price the curve as a basis, or untick "versus base".');
  });
});

function basisSpot(): SpotPriceForm {
  return {
    ...blankSpotForm('2026-11-13'),
    id: 'loc-1',
    name: 'SYN_SPOT_LOC',
    extrapolateFlat: true,
    points: [
      { date: '2026-11-30', price: null },
      { date: '2026-12-31', price: null },
      { date: '2027-03-31', price: null },
    ],
    averages: [{ ...blankAverage('2026-12'), price: 0.45, versusBase: true }],
    basis: {
      enabled: true,
      baseSpotId: 'spot-1',
      quotes: [
        { date: '2026-11-30', value: 0.4 },
        { date: '2027-03-31', value: 0.55 },
      ],
    },
  };
}

describe('basis spot prices (.4)', () => {
  it('the body carries the basis by date and spread quotes without base nearby / roll', () => {
    const body = spotBodyFromForm(basisSpot());
    expect(body.basis).toEqual({ base_commodity_spot_price_id: 'spot-1', quotes: [{ date: '2026-11-30', value: 0.4 }, { date: '2027-03-31', value: 0.55 }] });
    expect(body.average_quotes![0]).toMatchObject({ price: 0.45, versus_base: true });
    expect(body.average_quotes![0]).not.toHaveProperty('base_nearby');
    expect(body.average_quotes![0]).not.toHaveProperty('nearby');
    expect(spotNeedsBuild({ ...basisSpot(), averages: [], points: [{ date: '2026-11-30', price: 60 }] })).toBe(true);
  });

  it('round trip, and a cleared basis on a stored row sends null', () => {
    const stored = spotFormFromApi({ ...spotBodyFromForm(basisSpot()), id: 'loc-1' } as never);
    expect(stored.basis).toMatchObject({ enabled: true, baseSpotId: 'spot-1' });
    expect(stored.hadBasis).toBe(true);
    expect(stored.averages[0].versusBase).toBe(true);
    expect(spotBodyFromForm({ ...stored, basis: { ...stored.basis, enabled: false }, averages: [] }).basis).toBeNull();
    expect('basis' in spotBodyFromForm(blankSpotForm('2026-11-13'))).toBe(false);
  });

  it('blocks a missing base, itself as base, a basis off the points, and flags a priced point with a basis', () => {
    expect(spotBlocker(basisSpot())).toBeNull();
    expect(spotBlocker({ ...basisSpot(), basis: { ...basisSpot().basis, baseSpotId: '' } })).toBe('Basis: choose the base spot price.');
    expect(spotBlocker({ ...basisSpot(), basis: { ...basisSpot().basis, baseSpotId: 'loc-1' } })).toBe('Basis: a spot price cannot be its own base.');
    expect(spotBlocker({ ...basisSpot(), basis: { ...basisSpot().basis, quotes: [{ date: '2027-01-15', value: 0.5 }] } })).toMatch(/not one of the points/);
    const priced = { ...basisSpot(), points: [{ date: '2026-11-30', price: 60 }, ...basisSpot().points.slice(1)] };
    expect(spotBasisClashes(priced)).toEqual(['2026-11-30']);
  });

  it('basis refusals land on the basis quote / point / card', () => {
    const t = spotRefusalTargets(readBuildRefusal(env('commodity_curve_build_refused', 'curves[0].basis.quotes[1]: also has a price', [{ reason: 'BasisAndPrice', field: 'basis.quotes[1]', date: '2027-03-31' }])), basisSpot());
    expect(t.basisNotes.get(1)?.text).toBe('The point on 2027-03-31 has both a price and a basis quote: keep one of them.');
    expect(t.pointNotes.get(2)).toBeDefined();
    const cyc = spotRefusalTargets(
      readBuildRefusal(env('commodity_curve_build_refused', 'cycle', [{ reason: 'BasisCycle', field: 'basis.base_commodity_spot_price_id', cycle: [{ name: 'A', id: 'a' }, { name: 'B', id: 'b' }] }])),
      basisSpot(),
    );
    expect(cyc.basisMessage).toBe('The bases go round in a circle: A → B → A. A spot price cannot be priced from itself; choose another base.');
    const notSpot = spotRefusalTargets(readBuildRefusal(env('commodity_curve_build_refused', 'x', [{ reason: 'BaseNotSpot', field: 'basis.base_commodity_spot_price_id', base_curve_name: 'SYN_CL futures', base_commodity_curve: 'SYN_CL futures' }])), basisSpot());
    expect(notSpot.basisMessage).toMatch(/must be another spot price; SYN_CL futures is not/);
  });

  it('report points carry base price and basis for the chart and the basis table', () => {
    const res = {
      report: {
        status: 'Unique',
        unknowns: 2,
        equations: 2,
        rank: 2,
        max_repricing_difference: 0,
        months: [],
        points: [
          { date: '2026-11-30', price: 59.9, source: 'Basis', base_price: 59.5, basis: 0.4 },
          { date: '2026-12-31', price: 60.2, source: 'Solved', base_price: 59.76 },
        ],
      },
    } as never;
    expect(spotBasisPoints(res)).toEqual([
      { date: '2026-11-30', base: 59.5, basis: 0.4 },
      { date: '2026-12-31', base: 59.76, basis: 60.2 - 59.76 },
    ]);
    expect(spotReportAsCurveReport((res as { report: never }).report).months![0]).toMatchObject({ month: '2026-11-30', base_price: 59.5, basis: 0.4 });
  });
});

describe('spot chart: a spread quote (versus base) is a basis amount (.4)', () => {
  it('marks a versus-base segment, by the form row or the report', () => {
    const res = {
      report: {
        points: [],
        average_quotes: [
          { repriced: 0.4, difference: 0, status: 'Used', weights: [{ date: '2026-12-01', weight: 0.5 }, { date: '2026-12-31', weight: 0.5 }] },
          { repriced: 60, difference: 0, status: 'Used', weights: [{ date: '2027-01-04', weight: 1 }] },
          { repriced: 0.3, difference: 0, status: 'Used', versus_base: true, weights: [{ date: '2027-02-01', weight: 1 }] },
        ],
      },
    } as never;
    const rows = [{ ...blankAverage('2026-12'), versusBase: true }, blankAverage('2027-01')];
    expect(spotSegments(res, rows).map(s => s.versusBase)).toEqual([true, false, true]);
  });
});

describe('sensitivities of a basis build: the curve column (.4)', () => {
  const report = {
    status: 'Unique',
    unknowns: 3,
    equations: 3,
    rank: 3,
    max_repricing_difference: 0,
    months: [
      {
        month: '2027-02',
        price: 61.5,
        source: 'Solved',
        sensitivities: [
          { average_quote: 0, value: 1.5, curve: 1 },
          { month: '2027-01', value: -0.5, curve: 1 },
          { month: '2027-01', value: 0.3, curve: 0 },
          { average_quote: 0, value: 0.2, curve: 0 },
        ],
      },
    ],
  } as never;

  it('own inputs first; the base inputs are named by the base built with it', () => {
    const own = sensitivityCurve({ value: 1, curve: 1 } as never, { firstCurve: 1 });
    expect(own).toEqual({ own: true, key: 'own', label: 'this curve' });
    const base = sensitivityCurve({ value: 1, curve: 0 } as never, { firstCurve: 1, bases: [{ commodity_curve_id: 'cl-1', name: 'SYN_CL futures' }] });
    expect(base).toMatchObject({ own: false, label: 'SYN_CL futures' });
    // Own inputs without `curve`, base inputs with it: the same split.
    expect(sensitivityCurve({ value: 1 } as never, { firstCurve: null }).own).toBe(true);
    expect(sensitivityCurve({ value: 1, curve: 0 } as never, { firstCurve: null }).label).toBe('base (request entry 0)');
    // Explicit ids decide first.
    expect(sensitivityCurve({ value: 1, curve: 0, commodity_curve_id: 'bas-1' } as never, { ownId: 'bas-1', firstCurve: 1 }).own).toBe(true);
  });

  it('the heatmap keeps the same input of this curve and of the base apart', () => {
    const m = sensitivityMatrix(report, [{ ...blankAverage('2027-01'), kind: 'quarter' }], 'month', { bases: [{ commodity_curve_id: 'cl-1', name: 'SYN_CL futures' }] });
    expect(m.cols).toEqual(['Avg 1 Q1-27', '2027-01 futures', 'SYN_CL futures: 2027-01 price', 'SYN_CL futures: Avg 1']);
    expect(m.z[0]).toEqual([1.5, -0.5, 0.3, 0.2]);
    // On a basis contract the own month input is its basis quote, not a futures price.
    const b = sensitivityMatrix(report, [], 'month', { bases: [{ commodity_curve_id: 'cl-1', name: 'SYN_CL futures' }], basisInputs: new Set(['2027-01']) });
    expect(b.cols[1]).toBe('2027-01 basis');
    expect(b.cols[2]).toBe('SYN_CL futures: 2027-01 price');
  });
});

const priceResponse = (extra: Record<string, unknown> = {}): CommoditySwapPriceResponse =>
  ({
    pricing_history_id: null,
    request_id: 'r',
    as_of: '2026-11-13',
    result: { npv: 1, legs: [], deltas: [] },
    commodity_curves: [
      { commodity_curve_id: 'cl-1', name: 'SYN_CL built from quotes', contract_id: 'SYN_CL', currency: 'USD', unit: 'bbl', role: 'leg', report: { status: 'Underdetermined', rule: 'Smooth', max_repricing_difference: 1e-14, max_sensitivity: 3.2 } },
    ],
    spot_prices: [{ spot_price_id: 'sp-1', name: 'SYN_SPOT', currency: 'USD', unit: 'bbl' }],
    discount_curves: [],
    ...extra,
  }) as never;

describe('quote deltas and build summaries of a price (.4)', () => {
  const deltas = [
    { curve_id: 'SYN_CL', commodity_curve_id: 'cl-1', name: 'SYN_CL built from quotes', month: '2027-01', delta: 1200.5 },
    { curve_id: 'SYN_CL', commodity_curve_id: 'cl-1', name: 'SYN_CL built from quotes', average_quote: 0, delta: 30000 },
    { curve_id: 'SYN_SPOT', commodity_spot_price_id: 'sp-1', date: '2026-12-31', delta: -50 },
  ];

  it('reads quote_deltas under result (only)', () => {
    expect(quoteDeltasOf(priceResponse({ result: { npv: 1, legs: [], quote_deltas: deltas } }))).toHaveLength(3);
    expect(quoteDeltasOf(priceResponse({ quote_deltas: deltas }))).toEqual([]);
    expect(quoteDeltasOf(priceResponse())).toEqual([]);
  });

  it('groups by curve with a link, labels by month / date / average quote', () => {
    const g = groupQuoteDeltas(deltas);
    expect(g.map(x => [x.name, x.href, x.deltas.length])).toEqual([
      ['SYN_CL built from quotes', '/commodity-curves/cl-1', 2],
      ['SYN_SPOT', '/commodity-spot-prices/sp-1', 1],
    ]);
    expect(deltas.map(d => quoteDeltaLabel(d))).toEqual(['2027-01', 'avg quote 1', '2026-12-31']);
  });

  it('build cards: one per curve_builds entry (kind, role, links), none when nothing was built', () => {
    const cards = curveBuildCards(
      priceResponse({
        curve_builds: [
          { id: 'SYN_SPOT', kind: 'spot_price', name: 'SYN_SPOT base', commodity_spot_price_id: 'sp-0', role: 'base', status: 'Unique', max_repricing_difference: 0, max_sensitivity: 1 },
          { id: 'SYN_CL', kind: 'commodity_curve', name: 'SYN_CL built from quotes', commodity_curve_id: 'cl-1', role: 'leg', status: 'Underdetermined', max_repricing_difference: 1e-14, max_sensitivity: 3.2 },
        ],
      }),
    );
    expect(cards).toEqual([
      { key: 'spot_price:sp-0', name: 'SYN_SPOT base', kind: 'spot', role: 'base', href: '/commodity-spot-prices/sp-0', status: 'Unique', rule: null, maxRepricingDifference: 0, maxSensitivity: 1 },
      { key: 'commodity_curve:cl-1', name: 'SYN_CL built from quotes', kind: 'curve', role: 'leg', href: '/commodity-curves/cl-1', status: 'Underdetermined', rule: 'Smooth', maxRepricingDifference: 1e-14, maxSensitivity: 3.2 },
    ]);
    expect(curveBuildCards(priceResponse())).toEqual([]);
  });
});
