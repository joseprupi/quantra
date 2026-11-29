// The FX forward form and its mapping to the saved row (`{name, request}`)
// and to the price request. Trade body keys: see the orchestrator's
// `pricing/fx_forward/models.py` docstring.
import type { FxForwardPriceRequest, FxSpotRef } from '../../../lib/api/fxForwards';
import { addYears, nextWeekday, spotDate } from '../../../components/products/tradeDefaults';

export type FxDirection = 'BuyBase' | 'SellBase';

export interface InlineSpot {
  /** A typed rate, or a market-data series read at the As-Of. */
  mode: 'rate' | 'quote';
  rate: number | null;
  quoteId: string;
  spotDays: number;
  calendars: string[];
  convention: string;
}

export interface FxForwardForm {
  id?: string;
  name: string;
  baseCurrency: string;
  quoteCurrency: string;
  direction: FxDirection;
  baseNotional: number | null;
  forwardRate: number | null;
  maturityDate: string;
  reportingCurrency: string;
  baseCurveId: string;
  quoteCurveId: string;
  spotSource: 'saved' | 'inline';
  fxSpotId: string;
  inlineSpot: InlineSpot;
}

export function blankFxForward(asOf: string): FxForwardForm {
  return {
    name: '',
    baseCurrency: 'EUR',
    quoteCurrency: 'USD',
    direction: 'BuyBase',
    baseNotional: 1_000_000,
    forwardRate: 1.1,
    maturityDate: nextWeekday(addYears(spotDate(asOf), 1)),
    reportingCurrency: 'USD',
    baseCurveId: '',
    quoteCurveId: '',
    spotSource: 'inline',
    fxSpotId: '',
    inlineSpot: { mode: 'quote', rate: null, quoteId: ecbSpotSeries('EUR', 'USD'), spotDays: 2, calendars: ['TARGET', 'UnitedStates'], convention: 'Following' },
  };
}

/** The ECB reference-rate series of a EUR pair (`EUR.FX.ECB.EURUSD.1D.SPOT`); '' for other pairs. */
export function ecbSpotSeries(base: string, quote: string): string {
  return base === 'EUR' && /^[A-Z]{3}$/.test(quote) ? `EUR.FX.ECB.${base}${quote}.1D.SPOT` : '';
}

/** Name of an inline spot in the request (the trade names its spot by it). */
export function inlineSpotName(f: FxForwardForm): string {
  return `${f.baseCurrency}${f.quoteCurrency} spot`;
}

export function spotRefOf(f: FxForwardForm): FxSpotRef {
  if (f.spotSource === 'saved') return { id: f.fxSpotId };
  return {
    name: inlineSpotName(f),
    base_currency: f.baseCurrency,
    quote_currency: f.quoteCurrency,
    ...(f.inlineSpot.mode === 'quote' ? { quote_id: f.inlineSpot.quoteId } : { rate: f.inlineSpot.rate }),
    spot_days: f.inlineSpot.spotDays,
    settlement_calendars: f.inlineSpot.calendars,
    business_day_convention: f.inlineSpot.convention,
  };
}

/** The trade body (inline `fx_forward`, and the saved row's request without `pricing`). */
export function tradeOf(f: FxForwardForm): Record<string, unknown> {
  return {
    base_currency: f.baseCurrency,
    quote_currency: f.quoteCurrency,
    direction: f.direction,
    base_notional: f.baseNotional,
    forward_rate: f.forwardRate,
    maturity_date: f.maturityDate,
    reporting_currency: f.reportingCurrency,
    fx_spot: f.spotSource === 'saved' ? f.fxSpotId : inlineSpotName(f),
    base_discounting_curve: f.baseCurveId,
    quote_discounting_curve: f.quoteCurveId,
  };
}

function curveRefs(f: FxForwardForm): Array<{ id: string }> {
  const ids = [...new Set([f.baseCurveId, f.quoteCurveId].filter(Boolean))];
  return ids.map(id => ({ id }));
}

/** The stored row's request: the trade plus the market it prices on, by reference. */
export function savedRequestOf(f: FxForwardForm): Record<string, unknown> {
  return { ...tradeOf(f), pricing: { curves: curveRefs(f), fx_spots: [spotRefOf(f)] } };
}

/** The price request: by id when the saved trade is shown unedited, else inline. */
export function priceRequestOf(f: FxForwardForm, byReference: boolean, asOf: string): FxForwardPriceRequest {
  if (byReference && f.id) return { fx_forward_id: f.id, as_of: asOf };
  return { fx_forward: tradeOf(f), curves: curveRefs(f) as FxForwardPriceRequest['curves'], fx_spots: [spotRefOf(f)], as_of: asOf };
}

/** Back from a stored row. */
export function formFromRow(row: { id: string; name: string; request: Record<string, unknown> }, asOf: string): FxForwardForm {
  const r = row.request ?? {};
  const base = blankFxForward(asOf);
  const pricing = (r.pricing ?? {}) as { fx_spots?: FxSpotRef[] };
  const spot = pricing.fx_spots?.[0];
  const str = (v: unknown, d: string) => (typeof v === 'string' && v ? v : d);
  const num = (v: unknown, d: number | null) => (typeof v === 'number' ? v : d);
  return {
    id: row.id,
    name: row.name,
    baseCurrency: str(r.base_currency, base.baseCurrency),
    quoteCurrency: str(r.quote_currency, base.quoteCurrency),
    direction: r.direction === 'SellBase' ? 'SellBase' : 'BuyBase',
    baseNotional: num(r.base_notional ?? r.notional, base.baseNotional),
    forwardRate: num(r.forward_rate, base.forwardRate),
    maturityDate: str(r.maturity_date, base.maturityDate),
    reportingCurrency: str(r.reporting_currency, str(r.quote_currency, base.reportingCurrency)),
    baseCurveId: str(r.base_discounting_curve, ''),
    quoteCurveId: str(r.quote_discounting_curve, ''),
    spotSource: spot?.id ? 'saved' : 'inline',
    fxSpotId: spot?.id ?? '',
    inlineSpot: spot && !spot.id
      ? {
          mode: spot.quote_id ? 'quote' : 'rate',
          rate: spot.rate ?? null,
          quoteId: spot.quote_id ?? '',
          spotDays: spot.spot_days ?? base.inlineSpot.spotDays,
          calendars: spot.settlement_calendars ?? base.inlineSpot.calendars,
          convention: spot.business_day_convention ?? base.inlineSpot.convention,
        }
      : base.inlineSpot,
  };
}

/** Input problems that block Price and Save. */
export function fxForwardProblems(f: FxForwardForm): string[] {
  const out: string[] = [];
  if (!/^[A-Z]{3}$/.test(f.baseCurrency) || !/^[A-Z]{3}$/.test(f.quoteCurrency)) out.push('Enter the base and quote currencies (ISO codes).');
  else if (f.baseCurrency === f.quoteCurrency) out.push('The base and quote currencies must differ.');
  if (!(f.baseNotional !== null && f.baseNotional > 0)) out.push('The base notional must be greater than 0.');
  if (!(f.forwardRate !== null && f.forwardRate > 0)) out.push('Enter the forward rate (quote per base, greater than 0).');
  if (!f.maturityDate) out.push('Enter the maturity date.');
  if (!f.baseCurveId) out.push(`Choose the ${f.baseCurrency || 'base'} discount curve.`);
  if (!f.quoteCurveId) out.push(`Choose the ${f.quoteCurrency || 'quote'} discount curve.`);
  if (f.spotSource === 'saved' && !f.fxSpotId) out.push('Choose an FX spot.');
  if (f.spotSource === 'inline' && f.inlineSpot.mode === 'rate' && !(f.inlineSpot.rate !== null && f.inlineSpot.rate > 0)) out.push('Enter the FX spot rate.');
  if (f.spotSource === 'inline' && f.inlineSpot.mode === 'quote' && !f.inlineSpot.quoteId.trim()) out.push('Choose the market-data series of the FX spot.');
  if (f.spotSource === 'inline' && f.inlineSpot.calendars.length === 0) out.push('Choose at least one settlement calendar for the spot.');
  return out;
}
