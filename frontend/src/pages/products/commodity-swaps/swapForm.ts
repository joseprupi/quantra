// The commodity swap form: two legs, each a fixed price, the average of a
// futures contract (a saved commodity curve) or of a spot price (a saved spot
// price), with periods, quantity and payment terms. Pure conversions to and
// from the API trade.
import type { CommoditySwapLeg, CommoditySwapLeg4, CommoditySwapPriceRequest, CommoditySwapResponse, CommoditySwapTrade, CommoditySwapTrade4, FuturesObservation } from '../../../lib/api/commodities';
import { todayIso } from '../../../lib/time';

export type PriceKind = 'fixed' | 'futures' | 'spot';

export interface LegForm {
  payReceive: 'Pay' | 'Receive';
  priceKind: PriceKind;
  /** Fixed: one price, or one per period. */
  fixedPerPeriod: boolean;
  fixedPrice: number | null;
  fixedPrices: Array<number | null>;
  /** Futures. */
  curveId: string;
  nearby: number;
  rollDays: number;
  /** Futures: the daily average (nearby / roll apply) or one price per period (a contract that settles on a period average). */
  observation: FuturesObservation;
  /** Futures / spot spread (price units). */
  spread: number | null;
  /** Spot. */
  spotId: string;
  /** Periods. */
  explicitPeriods: boolean;
  startDate: string;
  endDate: string;
  frequency: 'Monthly' | 'Quarterly' | 'Semiannual' | 'Annual' | 'Once';
  periods: Array<{ start_date: string; end_date: string }>;
  /** Quantity. */
  quantityPerPeriod: boolean;
  quantity: number | null;
  quantities: Array<number | null>;
  quantityBasis: 'PerPeriod' | 'PerPricingDay';
  /** Payment. */
  paymentCalendar: string;
  paymentLag: number;
  paymentConvention: string;
  discountCurveId: string;
}

export interface CommoditySwapForm {
  id?: string;
  name: string;
  legs: [LegForm, LegForm];
  /** Two floating legs price only on the days both price (engine 0.17.0-commodities.4). */
  commonPricing: boolean;
  /** The stored row carried `common_pricing`: turning it off sends `false` (else the key is left out). */
  hadCommonPricing?: boolean;
}

const FREQ_MONTHS: Record<LegForm['frequency'], number> = { Monthly: 1, Quarterly: 3, Semiannual: 6, Annual: 12, Once: 0 };

/** Number of periods the leg has (generated: whole months spanned / months per period, rounded up). */
export function legPeriodCount(leg: LegForm): number {
  if (leg.explicitPeriods) return leg.periods.length;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(leg.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(leg.endDate) || leg.endDate < leg.startDate) return 0;
  const step = FREQ_MONTHS[leg.frequency];
  if (step === 0) return 1;
  const [sy, sm] = leg.startDate.split('-').map(Number);
  const [ey, em] = leg.endDate.split('-').map(Number);
  const months = (ey - sy) * 12 + (em - sm) + 1;
  return Math.max(1, Math.ceil(months / step));
}

/** Resize a per-period list to `n` entries (new entries copy the last value). */
export function resize<T>(values: T[], n: number, fill: T): T[] {
  if (values.length === n) return values;
  if (values.length > n) return values.slice(0, n);
  const last = values.length ? values[values.length - 1] : fill;
  return [...values, ...Array.from({ length: n - values.length }, () => last)];
}

export function blankLeg(payReceive: 'Pay' | 'Receive', kind: PriceKind, asOf: string): LegForm {
  // Default: six monthly periods from the first of next month.
  const base = /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? new Date(`${asOf}T00:00:00Z`) : new Date(`${todayIso()}T00:00:00Z`);
  const start = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  const end = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 7, 0)).toISOString().slice(0, 10);
  return {
    payReceive,
    priceKind: kind,
    fixedPerPeriod: false,
    fixedPrice: null,
    fixedPrices: [],
    curveId: '',
    nearby: 1,
    rollDays: 0,
    observation: 'DailyAverage',
    spread: 0,
    spotId: '',
    explicitPeriods: false,
    startDate: start,
    endDate: end,
    frequency: 'Monthly',
    periods: [],
    quantityPerPeriod: false,
    quantity: 10_000,
    quantities: [],
    quantityBasis: 'PerPeriod',
    paymentCalendar: 'UnitedStates',
    paymentLag: 5,
    paymentConvention: 'Following',
    discountCurveId: '',
  };
}

export function blankSwapForm(asOf: string): CommoditySwapForm {
  return { name: '', legs: [blankLeg('Pay', 'fixed', asOf), blankLeg('Receive', 'futures', asOf)], commonPricing: false };
}

const opposite = (p: 'Pay' | 'Receive'): 'Pay' | 'Receive' => (p === 'Pay' ? 'Receive' : 'Pay');

/** Set one leg's direction; the other leg follows. */
export function setDirection(form: CommoditySwapForm, legIndex: 0 | 1, payReceive: 'Pay' | 'Receive'): CommoditySwapForm {
  const legs = [...form.legs] as [LegForm, LegForm];
  legs[legIndex] = { ...legs[legIndex], payReceive };
  legs[1 - legIndex] = { ...legs[1 - legIndex], payReceive: opposite(payReceive) };
  return { ...form, legs };
}

export function legFromApi(leg: CommoditySwapLeg | CommoditySwapLeg4): LegForm {
  const p = leg.periods ?? {};
  const price = (leg.price ?? {}) as Record<string, unknown>;
  const kind: PriceKind = leg.price_type === 'CommodityFixedPrice' ? 'fixed' : leg.price_type === 'FuturesFloatingPrice' ? 'futures' : 'spot';
  const fixedPrices = Array.isArray(price.prices) ? (price.prices as number[]) : [];
  const explicit = Array.isArray(p.periods) && p.periods.length > 0;
  return {
    payReceive: leg.pay_receive,
    priceKind: kind,
    fixedPerPeriod: fixedPrices.length > 0,
    fixedPrice: typeof price.price === 'number' ? price.price : null,
    fixedPrices,
    curveId: typeof price.commodity_curve_id === 'string' ? price.commodity_curve_id : '',
    nearby: typeof price.nearby === 'number' ? price.nearby : 1,
    rollDays: typeof price.roll_days_before_expiry === 'number' ? price.roll_days_before_expiry : 0,
    observation: price.observation === 'OnePricePerPeriod' ? 'OnePricePerPeriod' : 'DailyAverage',
    spread: typeof price.spread === 'number' ? price.spread : 0,
    spotId: typeof price.spot_price_id === 'string' ? price.spot_price_id : '',
    explicitPeriods: explicit,
    startDate: p.start_date ?? (explicit ? p.periods![0].start_date : ''),
    endDate: p.end_date ?? (explicit ? p.periods![p.periods!.length - 1].end_date : ''),
    frequency: (p.frequency ?? 'Monthly') as LegForm['frequency'],
    periods: explicit ? p.periods!.map(x => ({ ...x })) : [],
    quantityPerPeriod: Array.isArray(leg.quantity.values) && leg.quantity.values.length > 0,
    quantity: leg.quantity.value ?? null,
    quantities: leg.quantity.values ?? [],
    quantityBasis: leg.quantity.basis,
    paymentCalendar: leg.payment_calendar,
    paymentLag: leg.payment_lag,
    paymentConvention: leg.payment_convention,
    discountCurveId: leg.discount_curve_id ?? '',
  };
}

export function legToApi(leg: LegForm): CommoditySwapLeg4 {
  const periods = leg.explicitPeriods ? { periods: leg.periods } : { start_date: leg.startDate, end_date: leg.endDate, frequency: leg.frequency };
  const n = legPeriodCount(leg);
  const quantity = leg.quantityPerPeriod
    ? { values: resize(leg.quantities, n, leg.quantity) as number[], basis: leg.quantityBasis }
    : { value: leg.quantity as number, basis: leg.quantityBasis };
  let price_type: CommoditySwapLeg['price_type'];
  let price: CommoditySwapLeg4['price'];
  if (leg.priceKind === 'fixed') {
    price_type = 'CommodityFixedPrice';
    price = leg.fixedPerPeriod ? { prices: resize(leg.fixedPrices, n, leg.fixedPrice) as number[] } : { price: leg.fixedPrice as number };
  } else if (leg.priceKind === 'futures') {
    price_type = 'FuturesFloatingPrice';
    // One price per period: no nearby / roll (the engine refuses them); the daily average keeps the old body.
    price =
      leg.observation === 'OnePricePerPeriod'
        ? { commodity_curve_id: leg.curveId, observation: 'OnePricePerPeriod', spread: leg.spread ?? 0 }
        : { commodity_curve_id: leg.curveId, nearby: leg.nearby, roll_days_before_expiry: leg.rollDays, spread: leg.spread ?? 0 };
  } else {
    price_type = 'SpotFloatingPrice';
    price = { spot_price_id: leg.spotId, spread: leg.spread ?? 0 };
  }
  return {
    pay_receive: leg.payReceive,
    periods,
    quantity,
    price_type,
    price,
    payment_calendar: leg.paymentCalendar,
    payment_lag: leg.paymentLag,
    payment_convention: leg.paymentConvention,
    discount_curve_id: leg.discountCurveId || null,
  };
}

export function swapFormFromApi(row: CommoditySwapResponse): CommoditySwapForm {
  const cp = (row as { common_pricing?: unknown }).common_pricing;
  return {
    id: row.id,
    name: row.name,
    legs: [legFromApi(row.leg1), legFromApi(row.leg2)],
    commonPricing: cp === true,
    ...(cp === true || cp === false ? { hadCommonPricing: true } : {}),
  };
}

/** The trade body: `common_pricing` only when set (or to clear it on a stored row that had it). */
export function tradeFromForm(form: CommoditySwapForm): CommoditySwapTrade {
  const trade: CommoditySwapTrade4 = { leg1: legToApi(form.legs[0]), leg2: legToApi(form.legs[1]) };
  if (form.commonPricing && commonPricingAvailability(form).available) trade.common_pricing = true;
  else if (form.hadCommonPricing) trade.common_pricing = false;
  return trade as CommoditySwapTrade;
}

/**
 * Whether "Common pricing" can be ticked: both legs floating and reading a
 * daily average (a fixed leg or a one-price-per-period leg is refused by the
 * engine). `reason` says why not.
 */
export function commonPricingAvailability(form: Pick<CommoditySwapForm, 'legs'>): { available: boolean; reason?: string } {
  const [a, b] = form.legs;
  if (a.priceKind === 'fixed' || b.priceKind === 'fixed') return { available: false, reason: 'Needs two floating legs: a fixed leg has no pricing days of its own.' };
  const perPeriod = form.legs.findIndex(l => l.priceKind === 'futures' && l.observation === 'OnePricePerPeriod');
  if (perPeriod >= 0) return { available: false, reason: `Leg ${perPeriod + 1} reads one price per period: common pricing needs both legs on a daily average.` };
  return { available: true };
}

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Problems that stop a save or a price (per leg, then the swap). */
export function legProblems(leg: LegForm, n: 1 | 2): string[] {
  const out: string[] = [];
  const name = `Leg ${n}`;
  if (leg.priceKind === 'fixed') {
    if (leg.fixedPerPeriod) {
      const prices = resize(leg.fixedPrices, legPeriodCount(leg), leg.fixedPrice);
      if (prices.length === 0 || prices.some(p => p === null)) out.push(`${name}: enter a fixed price for every period.`);
    } else if (leg.fixedPrice === null) out.push(`${name}: enter the fixed price.`);
  }
  if (leg.priceKind === 'futures' && !leg.curveId) out.push(`${name}: choose the commodity curve.`);
  if (leg.priceKind === 'futures' && leg.observation === 'OnePricePerPeriod' && leg.quantityBasis === 'PerPricingDay')
    out.push(`${name}: one price per period has no pricing days to count; use a quantity per period.`);
  if (leg.priceKind === 'spot' && !leg.spotId) out.push(`${name}: choose the spot price.`);
  if (leg.priceKind !== 'fixed' && leg.spread === null) out.push(`${name}: enter the spread (0 for none).`);
  if (leg.explicitPeriods) {
    if (leg.periods.length === 0 || leg.periods.some(p => !isDate(p.start_date) || !isDate(p.end_date))) out.push(`${name}: every period needs a start and an end date.`);
  } else if (!isDate(leg.startDate) || !isDate(leg.endDate)) out.push(`${name}: enter the start and end dates.`);
  else if (leg.endDate < leg.startDate) out.push(`${name}: the end date must be after the start.`);
  if (leg.quantityPerPeriod) {
    const qs = resize(leg.quantities, legPeriodCount(leg), leg.quantity);
    if (qs.length === 0 || qs.some(q => q === null)) out.push(`${name}: enter a quantity for every period.`);
  } else if (leg.quantity === null) out.push(`${name}: enter the quantity.`);
  if (!leg.discountCurveId) out.push(`${name}: choose the discount curve.`);
  return out;
}

export function swapProblems(form: CommoditySwapForm): string[] {
  const out = [...legProblems(form.legs[0], 1), ...legProblems(form.legs[1], 2)];
  if (form.legs[0].payReceive === form.legs[1].payReceive) out.push('One leg pays and the other receives.');
  const perPeriod = form.legs.findIndex(l => l.priceKind === 'futures' && l.observation === 'OnePricePerPeriod');
  const other = perPeriod >= 0 ? form.legs[1 - perPeriod] : null;
  if (other && other.quantityBasis === 'PerPricingDay')
    out.push(`Leg ${2 - perPeriod}: leg ${perPeriod + 1} reads one price per period, so there are no pricing days to count; use a quantity per period.`);
  return out;
}

/** The price request: by id when the saved swap is unchanged, else the trade inline. */
export function priceRequest(form: CommoditySwapForm, byId: boolean, asOf: string, observations = false): CommoditySwapPriceRequest {
  return {
    ...(byId && form.id ? { commodity_swap_id: form.id } : { commodity_swap: tradeFromForm(form) }),
    as_of: asOf,
    include_flows: true,
    include_build_details: true,
    ...(observations ? { include_observations: true } : {}),
  };
}

