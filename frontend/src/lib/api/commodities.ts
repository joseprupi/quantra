/**
 * Commodities: curves from futures quotes, spot prices and commodity swaps.
 *
 * Entities (owner-scoped, versioned, soft delete):
 *   - `/v1/commodity-curves`       a futures contract, today's quotes and the build settings
 *   - `/v1/commodity-spot-prices`  a spot price with forward points by date
 *   - `/v1/commodity-swaps`        a two-leg commodity swap (one stored row per trade)
 *
 * Calls:
 *   - `POST /v1/commodity-curves/build`  preview a build (nothing stored)
 *   - `POST /v1/price/swap/commodity`    price a swap (stored or inline)
 *
 * Types derive from the generated client. A refused build is a 422
 * `commodity_curve_build_refused` (or 404 `commodity_curve_build_not_found`)
 * whose `details[0]` carries the engine's own `reason` vocabulary and the
 * `field` of the platform body it is about. The portal reads those fields
 * only; the sentence is shown as written and never parsed here.
 */
import type { components } from './_generated/orchestrator';
import { orchestratorPost } from './orchestrator';
import type { ApiErrorEnvelope, OrchestratorResult } from './types';

type Schemas = components['schemas'];

export const COMMODITY_CURVES_PATH = '/v1/commodity-curves';
export const COMMODITY_SPOT_PRICES_PATH = '/v1/commodity-spot-prices';
export const COMMODITY_SWAPS_PATH = '/v1/commodity-swaps';

export type CommodityCurveBody = Schemas['CommodityCurveBody'];
export type CommodityContract = Schemas['CommodityContract'];
export type ContractMonth = Schemas['ContractMonth'];
export type ContractFixing = Schemas['ContractFixing'];
export type AverageQuote = Schemas['AverageQuote'];
export type CommodityPeriods = Schemas['CommodityPeriods'];
export type CommodityCurveResponse = Schemas['CommodityCurveResponse'];
export type CommodityCurveBuildRequest = Schemas['CommodityCurveBuildRequest'];
type BuildResponseBase = Omit<Schemas['CommodityCurveBuildResponse'], 'contract' | 'spot'>;
/** A curve build: the backend always returns `contract` (and `spot` only on a spot build). */
export type CommodityCurveBuildResponse = BuildResponseBase & { contract: CommodityContract };
/** A base built with a basis curve (nearest base first). */
export type BuiltBase = Schemas['BuiltBase'];
export type CommodityCurveReport = Schemas['CommodityCurveReport'];
export type ReportMonth = Schemas['ReportMonth'];
export type ReportAverageQuote = Schemas['ReportAverageQuote'];
export type QuoteSensitivity = Schemas['QuoteSensitivity'];

export type SpotPriceBody = Schemas['SpotPriceBody'];
export type SpotPriceResponse = Schemas['SpotPriceResponse'];
/** A spot point as sent: a price, or none = to be built from the average quotes. */
export type SpotPoint = Schemas['SpotPoint-Input'];
export type SpotFixing = Schemas['SpotFixing'];

export type CommoditySwapLeg = Schemas['CommoditySwapLeg'];
export type CommoditySwapTrade = Schemas['CommoditySwapTrade'];
export type CommoditySwapResponse = Schemas['CommoditySwapResponse'];
export type CommoditySwapPriceRequest = Schemas['CommoditySwapPriceRequest'];
export type CommoditySwapPriceResponse = Schemas['CommoditySwapPriceResponse'];
export type CommoditySwapResult = Schemas['CommoditySwapResult'];
export type CommodityFlow = Schemas['CommodityFlow'];
export type CommodityObservation = Schemas['CommodityObservation'];
export type CommodityPriceDelta = Schemas['CommodityPriceDelta'];
export type CommodityCurveUsed = Schemas['CommodityCurveUsed'];
/** A linked row's value as read from market data (build response, and per curve on a price response). */
export type ResolvedPriceQuote = Schemas['ResolvedPriceQuote'];

/** The series' provenance label for a value read ("synthetic"), when the API gives one; never the raw `source` (seeded values report `manual`). */
export function sourceLabelOf(q: ResolvedPriceQuote): string | null {
  const label = q.source_label;
  return typeof label === 'string' && label.trim() ? label.trim() : null;
}

/** How each live month (or spot point) was obtained (the engine's `source`; `Basis` = base price + a basis quote). */
export const MONTH_SOURCES = ['Quoted', 'Basis', 'Solved', 'Assumed', 'Interpolated', 'Extrapolated'] as const;
export type MonthSource = (typeof MONTH_SOURCES)[number];

export const CURVE_INTERPOLATIONS = ['Linear', 'LogLinear', 'BackwardFlat', 'ForwardFlat', 'KrugerCubic', 'NaturalCubic'] as const;
export const SPOT_INTERPOLATIONS = ['Linear', 'BackwardFlat', 'ForwardFlat'] as const;
export const BUILD_RULES = ['Flat', 'Smooth'] as const;
export type BuildRule = (typeof BUILD_RULES)[number];
export const PERIOD_FREQUENCIES = ['Monthly', 'Quarterly', 'Semiannual', 'Annual', 'Once'] as const;

/** A linked price has no value (or only a stale one) at the curve's as-of date. */
export const QUOTE_RESOLUTION_CODE = 'commodity_quote_resolution_failed';

/** One row of a `commodity_quote_resolution_failed` 422. */
export interface MissingLinkedQuote {
  quoteId: string;
  asOf?: string;
  /** The row in the curve body: `contract.months[3]` / `average_quotes[0]`. */
  field?: string;
  month?: string;
  averageQuote?: number;
  /** `stale`: a value exists but is older than allowed. */
  reason?: string;
  latestAsOf?: string;
  commodityCurve?: string;
  commodityCurveId?: string;
}

/** Codes of a refused build. */
export const BUILD_REFUSED_CODES = ['commodity_curve_build_refused', 'commodity_curve_build_not_found'] as const;

/** `details[0]` of a refused build (the engine's names, see the backend report). */
export interface BuildRefusal {
  /** The engine's sentence, verbatim. */
  message: string;
  code: string;
  requestId?: string;
  /** `QuoteConflict`, `RuleRequired`, `FlatCannotResolve`, `SmoothNotUnique`, `MonthOutsideRange`, ... */
  reason: string;
  /** Platform body path: `average_quotes[1]`, `rule`, `interpolation`, `contract.months[13]`; absent = the whole form. */
  field?: string;
  /** `engine` (structured details from the engine) or `parsed` (the backend's fallback). */
  source?: string;
  averageQuote?: number;
  month?: string;
  months: string[];
  impliedValue?: number;
  quotedValue?: number;
  gap?: number;
  /** `QuoteConflict`: the inputs the quote is determined by (linked ones carry their series). */
  dependsOn: Array<{ month?: string; date?: string; average_quote?: number; quote_id?: string }>;
  rule?: string;
  /** Spot builds: the point or pricing day the refusal is about (`DateOutsideRange`), or several (`NoPricedPoint`). */
  date?: string;
  dates: string[];
  /** Basis contracts: the base (a stored curve id, else its name), its name as the backend read it, and the base month without a price. */
  baseCurve?: string;
  baseCurveName?: string;
  baseMonth?: string;
  /** `BasisCycle`: the curves whose bases form the cycle, in the engine's order (`id` absent for an unsaved inline curve). */
  cycle: Array<{ name?: string; id?: string }>;
  /** The curve the engine refused (name / id); `base` when it is a base built for the requested curve, not the curve itself. */
  commodityCurve?: string;
  commodityCurveId?: string;
  commodityCurveRole?: string;
  /** The refused row is linked: its series and the value / date read. */
  quoteId?: string;
  resolvedValue?: number;
  resolvedDate?: string;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
/** A `cycle[]` entry: `{name, id}` (a bare string is read as a name). */
const cycleEntry = (v: unknown): { name?: string; id?: string } | null => {
  if (typeof v === 'string') return v ? { name: v } : null;
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const e = { name: str(o.name), id: str(o.id) };
  return e.name || e.id ? e : null;
};

/** Read a refused-build envelope (null when the error is something else). */
export function readBuildRefusal(envelope: ApiErrorEnvelope): BuildRefusal | null {
  if (!(BUILD_REFUSED_CODES as readonly string[]).includes(envelope.code)) return null;
  const d = (Array.isArray(envelope.details) ? envelope.details[0] : undefined) ?? {};
  // The platform field; without one, the engine's path read by the same parser.
  const target = parseFieldPath(str(d.field) ?? str(d.path));
  const field = target?.field || undefined;
  return {
    message: envelope.error,
    code: envelope.code,
    requestId: envelope.request_id ?? undefined,
    reason: str(d.reason) ?? 'InvalidInput',
    field,
    source: str(d.source),
    averageQuote: num(d.average_quote) ?? target?.averageRow,
    month: str(d.month),
    months: Array.isArray(d.months) ? d.months.filter((m): m is string => typeof m === 'string') : [],
    impliedValue: num(d.implied_value),
    quotedValue: num(d.quoted_value),
    gap: num(d.gap),
    dependsOn: Array.isArray(d.depends_on)
      ? (d.depends_on as unknown[])
          .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
          .map(x => ({ month: str(x.month), date: str(x.date), average_quote: num(x.average_quote), quote_id: str(x.quote_id) }))
      : [],
    rule: str(d.rule),
    date: str(d.date),
    dates: Array.isArray(d.dates) ? d.dates.filter((m): m is string => typeof m === 'string') : [],
    baseCurve: str(d.base_commodity_curve_id) ?? str(d.base_commodity_curve) ?? str(d.base_curve_name),
    baseCurveName: str(d.base_curve_name),
    baseMonth: str(d.base_month),
    cycle: Array.isArray(d.cycle) ? (d.cycle as unknown[]).map(cycleEntry).filter((x): x is { name?: string; id?: string } => !!x) : [],
    commodityCurve: str(d.commodity_curve),
    commodityCurveId: str(d.commodity_curve_id),
    commodityCurveRole: str(d.commodity_curve_role),
    quoteId: str(d.quote_id),
    resolvedValue: num(d.resolved_value),
    resolvedDate: str(d.resolved_date),
  };
}

/** Read a `commodity_quote_resolution_failed` envelope: one entry per linked row without a value (null for any other error). */
export function readQuoteResolutionFailure(envelope: ApiErrorEnvelope): MissingLinkedQuote[] | null {
  if (envelope.code !== QUOTE_RESOLUTION_CODE) return null;
  const details = Array.isArray(envelope.details) ? envelope.details : [];
  return details
    .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object')
    .map(d => ({
      quoteId: str(d.quote_id) ?? str(d.canonical_id) ?? '',
      asOf: str(d.as_of),
      field: str(d.field),
      month: str(d.month),
      averageQuote: num(d.average_quote),
      reason: str(d.reason),
      latestAsOf: str(d.latest_as_of),
      commodityCurve: str(d.commodity_curve),
      commodityCurveId: str(d.commodity_curve_id),
    }));
}

/**
 * The market-data series id a row links to by the naming rule:
 * `<CCY>.COMMOD.<CONTRACT>.FUT.<YYYY-MM>.PRICE` (a contract month) or
 * `<CCY>.COMMOD.<CONTRACT>.AVG.<PERIOD>.PRICE` (an average quote; PERIOD
 * `YYYY-MM`, `YYYYQn`, `YYYYHn` or `YYYY`). Null when the currency or the
 * contract id cannot form one.
 */
export function commoditySeriesId(currency: string, contractId: string, kind: 'FUT' | 'AVG', period: string): string | null {
  const ccy = currency.trim().toUpperCase();
  const contract = contractId.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(ccy) || !/^[A-Z0-9_]+$/.test(contract) || !period) return null;
  return `${ccy}.COMMOD.${contract}.${kind}.${period}.PRICE`;
}

// ---------------------------------------------------------------------------
// Field paths: the ONE parser. Every refusal (curve build, spot build, swap)
// names a field either as a platform body path (`contract.months[2]`,
// `average_quotes[1]`, `points[3]`, `basis.quotes[0]`, `leg2.periods[0]`) or,
// when the backend passes it through, as the engine's plain request path
// (engine 0.17.0-commodities.4: `curves[0].contract.months[2].last_trade_date`,
// `pricing.commodity.curve_builds[1].average_quotes[0]`,
// `swaps[0].commodity_swap.leg2.periods[0] (2026-11-01 to 2026-11-30): ...`).
// Both read to the same target; nothing else in the portal parses a path.
// ---------------------------------------------------------------------------

/** What a field path points at, relative to one entity body. */
export interface FieldTarget {
  /** The path relative to the entity body (`contract.months[2].last_trade_date`, `leg2.periods[0]`). */
  field: string;
  /** Index of the engine request entry (`curves[i]`, `curve_builds[i]`, `contracts[i]`, `spot_prices[i]`), when the path is the engine's. */
  entry?: number;
  entryKind?: 'curves' | 'curve_builds' | 'contracts' | 'spot_prices';
  /** Index of the swap (`swaps[i]`), when the path is the engine's swap path. */
  swap?: number;
  monthRow?: number;
  pointRow?: number;
  averageRow?: number;
  basisQuoteRow?: number;
  /** A swap leg (1 or 2) and the part of it the path names. */
  leg?: 1 | 2;
  legPart?: 'periods' | 'price' | 'quantity' | 'payment' | 'discount' | 'other';
  periodRow?: number;
  /** `(2026-11-01 to 2026-11-30)` after a period path. */
  periodDates?: { start: string; end: string };
}

const idx = (m: RegExpMatchArray | null | undefined): number | undefined => (m ? Number(m[1]) : undefined);

/** Read a platform field or an engine path (null when empty). */
export function parseFieldPath(path: string | null | undefined): FieldTarget | null {
  if (!path || typeof path !== 'string') return null;
  let p = path.trim();
  if (!p) return null;
  // The period's dates follow a period path in the engine's refusals about the data read.
  const dates = p.match(/^[^\s(]*\s*\((\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\)/);
  // The path is the first token: anything after a space or a colon is the sentence.
  p = p.split(/[\s:]/)[0];
  const out: FieldTarget = { field: p };
  let m: RegExpMatchArray | null;
  if ((m = p.match(/^(?:pricing\.commodity\.)?(curve_builds|contracts|spot_prices)\[(\d+)\]\.?(.*)$/))) {
    out.entryKind = m[1] as FieldTarget['entryKind'];
    out.entry = Number(m[2]);
    // A finished contract / spot price is the body's contract / the spot itself.
    p = m[1] === 'contracts' ? `contract${m[3] ? `.${m[3]}` : ''}` : m[3];
  } else if ((m = p.match(/^curves\[(\d+)\]\.?(.*)$/))) {
    out.entryKind = 'curves';
    out.entry = Number(m[1]);
    p = m[2];
  } else if ((m = p.match(/^swaps\[(\d+)\]\.commodity_swap\.?(.*)$/))) {
    out.swap = Number(m[1]);
    p = m[2];
  }
  // A spot's points / quotes are top-level in the platform body.
  if (p.startsWith('spot.')) p = p.slice(5);
  out.field = p;
  out.monthRow = idx(p.match(/^contract\.months\[(\d+)\]/));
  out.pointRow = idx(p.match(/^points\[(\d+)\]/));
  out.averageRow = idx(p.match(/^average_quotes\[(\d+)\]/));
  out.basisQuoteRow = idx(p.match(/^basis\.quotes\[(\d+)\]/));
  const leg = p.match(/^leg([12])(?:\.(.*))?$/);
  if (leg) {
    out.leg = Number(leg[1]) as 1 | 2;
    const rest = leg[2] ?? '';
    out.periodRow = idx(rest.match(/^periods\[(\d+)\]/)) ?? idx(rest.match(/^periods\.periods\[(\d+)\]/));
    out.legPart = rest.startsWith('periods')
      ? 'periods'
      : rest.startsWith('price')
        ? 'price'
        : rest.startsWith('quantity')
          ? 'quantity'
          : rest.startsWith('payment')
            ? 'payment'
            : rest.startsWith('discount')
              ? 'discount'
              : 'other';
  }
  if (dates) out.periodDates = { start: dates[1], end: dates[2] };
  for (const k of Object.keys(out) as Array<keyof FieldTarget>) if (out[k] === undefined) delete out[k];
  return out;
}

/** Index of the quote-sheet row a field names (`contract.months[3]...` or `curves[0].contract.months[3]...` → 3). */
export function monthRowOfField(field: string | undefined): number | undefined {
  return parseFieldPath(field)?.monthRow;
}

/** Index of the spot point a field names (`points[3]...`, `spot.points[3]...`, `curves[0].spot.points[3]` → 3). */
export function pointRowOfField(field: string | undefined): number | undefined {
  return parseFieldPath(field)?.pointRow;
}

/** Index of the basis quote a field names (`basis.quotes[1]...` → 1). */
export function basisQuoteRowOfField(field: string | undefined): number | undefined {
  return parseFieldPath(field)?.basisQuoteRow;
}

/** Index of the average-quote row a field names (`average_quotes[2]...` → 2). */
export function averageRowOfField(field: string | undefined): number | undefined {
  return parseFieldPath(field)?.averageRow;
}

/** `POST /v1/commodity-curves/build`: a stored curve by id or an inline body. Nothing is stored. */
export function buildCommodityCurve(
  request: CommodityCurveBuildRequest,
  opts?: { signal?: AbortSignal },
): Promise<OrchestratorResult<CommodityCurveBuildResponse>> {
  return orchestratorPost<CommodityCurveBuildResponse>(`${COMMODITY_CURVES_PATH}/build`, request, { quiet: true, signal: opts?.signal });
}

/** `POST /v1/price/swap/commodity`: by `commodity_swap_id` or an inline `commodity_swap`. */
export function priceCommoditySwap(request: CommoditySwapPriceRequest): Promise<OrchestratorResult<CommoditySwapPriceResponse>> {
  return orchestratorPost<CommoditySwapPriceResponse>('/v1/price/swap/commodity', request);
}

// ---------------------------------------------------------------------------
// 0.17.0-commodities.3: spot price builds and basis contracts (generated types).
// ---------------------------------------------------------------------------

/** `POST` path of a spot build (the curve build route, with `commodity_spot_price*` instead of `commodity_curve*`). */
export const SPOT_BUILD_PATH = `${COMMODITY_CURVES_PATH}/build`;

/** An average quote on a spot price: no `nearby` / `roll_days_before_expiry` (422 `commodity_spot_field_forbidden`). */
export type SpotAverageQuote = Omit<Schemas['SpotAverageQuote'], 'nearby' | 'roll_days_before_expiry'>;

/** Kept as aliases of the generated shapes (the .3 pages were written against these names). */
export type SpotPoint3 = SpotPoint;
export type SpotPriceBody3 = SpotPriceBody;
export type SpotBuildRequest = CommodityCurveBuildRequest;
export type SpotSensitivity = QuoteSensitivity;
export type SpotReportPoint = Schemas['ReportPoint'];
export type SpotReportAverageQuote = ReportAverageQuote;
export type SpotBuildReport = CommodityCurveReport;
export type BuiltSpot = Schemas['BuiltSpot'];

/** A spot build: the backend always returns `spot` (the spot with every point priced). */
export type SpotBuildResponse = BuildResponseBase & { spot: BuiltSpot };

/** `POST /v1/commodity-curves/build` with a spot price (stored by id, inline, or both: the id names the edited body). Nothing is stored. */
export function buildCommoditySpotPrice(request: SpotBuildRequest, opts?: { signal?: AbortSignal }): Promise<OrchestratorResult<SpotBuildResponse>> {
  return orchestratorPost<SpotBuildResponse>(SPOT_BUILD_PATH, request, { quiet: true, signal: opts?.signal });
}

export const BASIS_PRICE_MODES = ['SameMonth', 'MonthAverage'] as const;
export type BasisPriceMode = (typeof BASIS_PRICE_MODES)[number];

/** A month's basis quote: its price = base price + `value`. */
export type BasisQuote = Schemas['BasisQuote'];

/** `basis` on a stored commodity curve: priced as another stored curve (its base) plus quoted bases (normalised by `basisOf`). */
export type CurveBasis = Omit<Schemas['CommodityBasis'], 'base_commodity_curve_id' | 'base_contract_id' | 'quotes'> & {
  base_commodity_curve_id: string;
  quotes: BasisQuote[];
};

/** A built month of a basis contract: its base price and basis. */
export type ReportMonth3 = ReportMonth;

/** The basis block of a curve row (read from the stored row; absent on a plain contract). */
export function basisOf(row: object | null | undefined): CurveBasis | null {
  const b = (row as { basis?: unknown } | null | undefined)?.basis as Partial<CurveBasis> | null | undefined;
  if (!b || typeof b !== 'object' || typeof b.base_commodity_curve_id !== 'string') return null;
  return {
    base_commodity_curve_id: b.base_commodity_curve_id,
    base_price: b.base_price === 'MonthAverage' ? 'MonthAverage' : 'SameMonth',
    base_month_offset: b.base_month_offset ?? null,
    base_nearby: b.base_nearby ?? null,
    base_roll_days_before_expiry: b.base_roll_days_before_expiry ?? null,
    quotes: Array.isArray(b.quotes) ? b.quotes.filter(q => q && typeof q.month === 'string' && typeof q.value === 'number') : [],
  };
}

/** "basis to <base name>" for a stored curve (null for a plain contract). */
export function basisLabel(row: object, byId: Map<string, { name: string }>): string | null {
  const b = basisOf(row);
  if (!b) return null;
  const base = byId.get(b.base_commodity_curve_id);
  return `basis to ${base ? base.name : 'a curve that is not available'}`;
}

// ---------------------------------------------------------------------------
// 0.17.0-commodities.4: common pricing, one price per period, basis on spot
// prices, spread quotes versus the base, curve builds in the swap request
// (`quote_deltas`, `curve_builds`). Written as additions to the generated
// shapes so they keep compiling when the client is regenerated from the
// backend that carries them; every field is optional on read.
// ---------------------------------------------------------------------------

/** How a futures leg reads its contract: the daily average, or one price per period (a contract that settles on a period average). */
export const FUTURES_OBSERVATIONS = ['DailyAverage', 'OnePricePerPeriod'] as const;
export type FuturesObservation = (typeof FUTURES_OBSERVATIONS)[number];

/** A futures leg's price: with `OnePricePerPeriod`, `nearby` and the roll are not sent (the engine refuses them). */
export type FuturesPrice4 = Omit<Schemas['FuturesPrice'], 'nearby' | 'roll_days_before_expiry'> & {
  nearby?: number | null;
  roll_days_before_expiry?: number | null;
  observation?: FuturesObservation | null;
};

export type CommoditySwapLeg4 = Omit<CommoditySwapLeg, 'price'> & { price: Schemas['FixedPrice'] | FuturesPrice4 | Schemas['SpotPrice'] };

/** A swap with `common_pricing` (two floating legs price on the days both price). */
export type CommoditySwapTrade4 = { leg1: CommoditySwapLeg4; leg2: CommoditySwapLeg4; common_pricing?: boolean | null };

/** An average quote quoted as a spread to the base (basis builds only): `price` = this curve's average − the base's average. */
export type AverageQuote4 = AverageQuote & {
  versus_base?: boolean | null;
  /** Contract builds: the base side's nearby month and roll (required with `versus_base`). */
  base_nearby?: number | null;
  base_roll_days_before_expiry?: number | null;
};
export type SpotAverageQuote4 = SpotAverageQuote & { versus_base?: boolean | null };

/** `basis` on a spot price: priced as another stored spot price (its base) plus basis quotes by date. */
export interface SpotBasis {
  base_commodity_spot_price_id: string;
  quotes: Array<{ date: string; value: number }>;
}

/** The spot price body with an optional basis (`null` in a PATCH makes it a plain spot again). */
export type SpotPriceBody4 = Omit<SpotPriceBody, 'average_quotes'> & { average_quotes?: SpotAverageQuote4[]; basis?: SpotBasis | null };

/** A built point of a basis spot price adds its base price and basis. */
export type ReportPoint4 = SpotReportPoint & { base_price?: number | null; basis?: number | null };

/** A spot price base built with a basis spot (nearest base first): `bases[]` of a spot build. */
export interface BuiltSpotBase {
  commodity_spot_price_id?: string | null;
  name?: string | null;
  currency?: string | null;
  unit?: string | null;
  spot?: BuiltSpot | null;
  report?: SpotBuildReport | null;
}

/** Read the spot basis of a stored row (null for a plain spot). */
export function spotBasisOf(row: object | null | undefined): SpotBasis | null {
  const b = (row as { basis?: unknown } | null | undefined)?.basis as Partial<SpotBasis> | null | undefined;
  if (!b || typeof b !== 'object' || typeof b.base_commodity_spot_price_id !== 'string') return null;
  return {
    base_commodity_spot_price_id: b.base_commodity_spot_price_id,
    quotes: Array.isArray(b.quotes) ? b.quotes.filter(q => q && typeof q.date === 'string' && typeof q.value === 'number') : [],
  };
}

/**
 * A sensitivity of a built month / point. Engine .4: a basis entry also lists
 * its bases' inputs, each with `curve` (the base's entry index in the
 * engine request); the backend adds the base's name / id when it knows them.
 */
export type QuoteSensitivity4 = QuoteSensitivity & {
  curve?: number | null;
  /** The base's name (backend). */
  curve_name?: string | null;
  commodity_curve_id?: string | null;
  commodity_spot_price_id?: string | null;
  /** `base` on an input of a base; absent on the entry's own inputs. */
  commodity_curve_role?: string | null;
};

/**
 * Which curve an input of a sensitivity belongs to: this curve (`own`) or a
 * base. Explicit fields decide first (`commodity_curve_role`, an id other
 * than this curve's); else the engine's `curve` index compared with the
 * month's FIRST sensitivity (the engine lists the entry's own inputs first,
 * then its bases'), so it works whether or not the own inputs carry `curve`.
 */
export function sensitivityCurve(
  s: QuoteSensitivity4,
  ctx: {
    ownId?: string | null;
    /** `curve` of the first sensitivity of the same month / point. */
    firstCurve?: number | null;
    names?: (id: string) => string | undefined;
    /** The bases built with this curve (nearest first). */
    bases?: Array<{ commodity_curve_id?: string | null; name?: string | null }>;
  } = {},
): { own: boolean; key: string; label: string } {
  const id = s.commodity_curve_id ?? s.commodity_spot_price_id ?? null;
  const role = s.commodity_curve_role ?? null;
  let own: boolean;
  if (role) own = role !== 'base';
  else if (id) own = !!ctx.ownId && id === ctx.ownId;
  else own = (s.curve ?? null) === (ctx.firstCurve ?? null);
  if (own) return { own: true, key: 'own', label: 'this curve' };
  const bases = ctx.bases ?? [];
  const named = (id && (ctx.names?.(id) ?? bases.find(b => b.commodity_curve_id === id)?.name)) || s.curve_name || (bases.length === 1 ? bases[0].name : null);
  const label = named || (typeof s.curve === 'number' ? `base (request entry ${s.curve})` : 'base');
  return { own: false, key: id ?? (named ? `n:${named}` : `curve:${s.curve ?? '?'}`), label };
}

/**
 * The change of the swap's NPV per unit change of one INPUT quote of a curve
 * built for the price (`result.quote_deltas[]`): a direct month / point price
 * or a basis quote (`month` / `date`), or an average quote (`average_quote`).
 * The backend adds `kind`, `name`, the entity id, the body row (`field`) and,
 * for a linked row, `quote_id`.
 */
export type QuoteDelta = Schemas['CommodityQuoteDelta'];

/** An entry the engine built inside the pricing call (`curve_builds[]` at the response root, request order). */
export type CurveBuildSummary = Schemas['CurveBuildUsed'];

/** The quote deltas of a price response (`result.quote_deltas`). */
export function quoteDeltasOf(res: CommoditySwapPriceResponse | null | undefined): QuoteDelta[] {
  const list = res?.result?.quote_deltas ?? [];
  return Array.isArray(list) ? list.filter(d => d && typeof d.delta === 'number') : [];
}

/** Group quote deltas by the curve they belong to, in the response order. */
export function groupQuoteDeltas(deltas: QuoteDelta[]): Array<{ key: string; curveId: string; name: string; href?: string; deltas: QuoteDelta[] }> {
  const groups = new Map<string, { key: string; curveId: string; name: string; href?: string; deltas: QuoteDelta[] }>();
  for (const d of deltas) {
    const key = d.commodity_curve_id ?? d.commodity_spot_price_id ?? d.curve_id ?? '—';
    if (!groups.has(key)) {
      const href = d.commodity_curve_id ? `/commodity-curves/${d.commodity_curve_id}` : d.commodity_spot_price_id ? `/commodity-spot-prices/${d.commodity_spot_price_id}` : undefined;
      groups.set(key, { key, curveId: d.curve_id ?? key, name: d.name ?? d.curve_id ?? key, href, deltas: [] });
    }
    groups.get(key)!.deltas.push(d);
  }
  return [...groups.values()];
}

/** The input a quote delta is about, in words: "2027-01", "2026-12-31", "avg quote 2". */
export function quoteDeltaLabel(d: QuoteDelta): string {
  if (d.month) return d.month;
  if (d.date) return d.date;
  if (typeof d.average_quote === 'number') return `avg quote ${d.average_quote + 1}`;
  return '—';
}

/**
 * The build summaries of the curves / spot prices a price built: one card per
 * `curve_builds[]` entry (empty when the swap built nothing). The rule comes
 * from the matching `commodity_curves[]` / `spot_prices[]` entry.
 */
export function curveBuildCards(res: CommoditySwapPriceResponse): Array<{
  key: string;
  name: string;
  kind: 'curve' | 'spot';
  role?: string | null;
  href?: string;
  status: string;
  rule?: string | null;
  maxRepricingDifference?: number | null;
  maxSensitivity?: number | null;
}> {
  const curves = res.commodity_curves ?? [];
  const spots = res.spot_prices ?? [];
  return (res.curve_builds ?? []).map((b: CurveBuildSummary) => {
    const spot = b.kind === 'spot_price';
    const c = spot ? undefined : curves.find(x => (b.commodity_curve_id && x.commodity_curve_id === b.commodity_curve_id) || (!b.commodity_curve_id && x.name === b.name));
    const s = spot ? spots.find(x => (b.commodity_spot_price_id && x.spot_price_id === b.commodity_spot_price_id) || (!b.commodity_spot_price_id && x.name === b.name)) : undefined;
    return {
      key: `${b.kind}:${b.commodity_curve_id ?? b.commodity_spot_price_id ?? b.id}`,
      name: b.name,
      kind: spot ? ('spot' as const) : ('curve' as const),
      role: b.role ?? 'leg',
      href: b.commodity_curve_id ? `/commodity-curves/${b.commodity_curve_id}` : b.commodity_spot_price_id ? `/commodity-spot-prices/${b.commodity_spot_price_id}` : undefined,
      status: b.status,
      rule: c?.report?.rule ?? s?.report?.rule ?? null,
      maxRepricingDifference: b.max_repricing_difference,
      maxSensitivity: b.max_sensitivity ?? null,
    };
  });
}

/**
 * A refused swap price (engine .4 puts `details` on every 400 / 404 of the
 * swap endpoint): the leg and the part of it the refusal is about, read from
 * the platform `field` or the engine `path` by the one parser, plus the
 * engine's reason and the day / month it names. Null when the error names no
 * swap field (shown as a plain error).
 */
export interface SwapRefusal {
  message: string;
  code: string;
  reason: string;
  field?: string;
  leg?: 1 | 2;
  legPart?: FieldTarget['legPart'];
  periodRow?: number;
  periodDates?: { start: string; end: string };
  commonPricing: boolean;
  date?: string;
  month?: string;
  contractId?: string;
  /** The curve's name when the details carry it (the contract otherwise). */
  curveName?: string;
  spotId?: string;
  /**
   * The exact field of the leg the refusal is about, relative to the leg
   * (`price_type`, `price.observation`), from details `leg_field`.
   */
  legField?: string;
  /** Why common pricing is refused on that leg (`fixed` | `one_price_per_period`). */
  legCause?: string;
  /** A daily-average leg past the listing: the nearby it needs and the last month the contract lists. */
  nearby?: number;
  lastListedMonth?: string;
}

export function readSwapRefusal(envelope: ApiErrorEnvelope): SwapRefusal | null {
  const d = (Array.isArray(envelope.details) ? envelope.details[0] : undefined) ?? {};
  const t = parseFieldPath(str(d.field) ?? str(d.path));
  if (!t) return null;
  const commonPricing = t.field === 'common_pricing' || str(d.reason) === 'NoCommonPricingDay';
  // The leg a refusal is about: its own path, else `leg` in the details
  // ("leg1" / "leg2", the common-pricing refusal), else a detail whose field is on a leg.
  if (!t.leg) {
    const all = Array.isArray(envelope.details) ? (envelope.details as Array<Record<string, unknown>>) : [];
    const leg = legOfDetail(d) ?? all.map(x => legOfDetail(x ?? {}) ?? parseFieldPath(str(x?.field))?.leg).find(l => l !== undefined);
    if (leg) t.leg = leg;
  }
  // `leg_field` (`leg1.price_type`, `leg2.price.observation`) names the leg and its exact field.
  const lf = parseFieldPath(str(d.leg_field));
  const legField = lf?.leg ? lf.field.replace(/^leg[12]\./, '') : undefined;
  if (!t.leg && lf?.leg) {
    t.leg = lf.leg;
    t.legPart = lf.legPart;
  }
  if (!t.leg && !commonPricing) return null;
  // A period's index and dates come with the refusal (`period_index`, `period`); the sentence is never read.
  const p = d.period as { start_date?: unknown; end_date?: unknown } | null | undefined;
  const start = str(p?.start_date);
  const end = str(p?.end_date);
  const dates = start && end ? { start, end } : undefined;
  return {
    message: envelope.error,
    code: envelope.code,
    reason: str(d.reason) ?? 'InvalidInput',
    field: t.field,
    leg: t.leg,
    legPart: t.legPart,
    periodRow: num(d.period_index) ?? t.periodRow,
    periodDates: dates,
    commonPricing,
    date: str(d.date),
    month: str(d.month),
    contractId: str(d.contract_id),
    curveName: str(d.curve_name) ?? str(d.commodity_curve) ?? str(d.name),
    spotId: str(d.spot_id),
    legField: lf?.leg === t.leg ? legField : undefined,
    legCause: str(d.leg_cause),
    nearby: num(d.nearby),
    lastListedMonth: str(d.last_listed_month),
  };
}

/** `leg` of a refusal detail: "leg1" / "leg2" (or 1 / 2). */
function legOfDetail(d: Record<string, unknown>): 1 | 2 | undefined {
  const v = d.leg;
  const m = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim().match(/^(?:leg)?([12])$/i)?.[1] : undefined;
  return m === '1' ? 1 : m === '2' ? 2 : undefined;
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** `2027-03` → `March 2027` (anything else as given). */
export function monthLabel(month: string): string {
  const m = month.match(/^(\d{4})-(\d{2})(?:-\d{2})?$/);
  const i = m ? Number(m[2]) - 1 : -1;
  return m && i >= 0 && i < 12 ? `${MONTH_NAMES[i]} ${m[1]}` : month;
}

/** The lead line of a refused swap price, in the page's words (the engine's sentence is kept underneath). */
export function swapRefusalLead(r: SwapRefusal): string {
  const period = r.periodRow !== undefined ? `period ${r.periodRow + 1}${r.periodDates ? ` (${r.periodDates.start} to ${r.periodDates.end})` : ''}` : r.periodDates ? `the period ${r.periodDates.start} to ${r.periodDates.end}` : 'a period';
  const where = r.leg ? `Leg ${r.leg}, ${period}` : capitalFirst(period);
  // A daily-average leg past the listing (whatever reason the engine gave): the
  // month it needs is not listed, so none is named; the day, nearby and last month are.
  if (!r.month && r.nearby !== undefined && r.lastListedMonth) {
    const contract = r.contractId ?? r.curveName;
    return `${where}: pricing day ${r.date ?? 'a day'} needs nearby ${r.nearby} after the last listed month ${monthLabel(r.lastListedMonth)}${contract ? ` of ${contract}` : ''}. Add months to the curve, or shorten the leg.`;
  }
  switch (r.reason) {
    case 'MissingFixing':
      return `${where}: no fixing${r.month ? ` of ${r.month}` : ''}${r.date ? ` on ${r.date}` : ''} (a pricing day before the valuation date). Add it to the ${r.spotId ? 'spot price' : 'commodity curve'}'s fixings.`;
    case 'MonthWithoutPrice':
      return `${where} reads ${r.month ?? 'a month'}${r.contractId ? ` of ${r.contractId}` : ''}, which has no price. Give it a price or a quote on the curve.`;
    case 'MonthNotListed': {
      const contract = r.contractId ?? r.curveName;
      if (r.month && contract) return `${where} needs ${monthLabel(r.month)}, which ${contract} does not list. Add the month to the curve, or shorten the leg.`;
      return `${where} needs ${r.month ?? 'a month'} that ${r.contractId ?? 'the contract'} does not list. Add the month to the curve, or shorten the leg.`;
    }
    case 'DateOutsidePoints':
      return `${where} reads the spot on ${r.date ?? 'a day'}, outside its points. Add a point there or hold the nearest point flat on the spot price.`;
    case 'NoPricingDay':
      return `${where} has no pricing day. Check the period's dates and the calendar of its price.`;
    case 'NoCommonPricingDay':
      return `${r.leg ? where : capitalFirst(period)} has no day on which both legs price: common pricing cannot be used for it.`;
    case 'UnknownContract':
    case 'UnknownSpotPrice':
    case 'UnknownDiscountingCurve':
      return `${r.leg ? `Leg ${r.leg}` : 'The swap'} refers to something the price did not receive (${r.reason === 'UnknownDiscountingCurve' ? 'the discount curve' : r.reason === 'UnknownSpotPrice' ? 'the spot price' : 'the commodity curve'}). Choose it again.`;
    case 'NotFinite':
      return `${where}: the result is not a finite number. Check the quantities and prices.`;
    default:
      if (r.commonPricing && r.leg && r.legCause === 'fixed')
        return `Leg ${r.leg} is a fixed price: common pricing needs two floating legs. Make it a futures or spot average, or turn common pricing off.`;
      if (r.commonPricing && r.leg && r.legCause === 'one_price_per_period')
        return `Leg ${r.leg} reads one price per period: common pricing needs pricing days on both legs. Use a daily average, or turn common pricing off.`;
      if (r.commonPricing) return `Common pricing is not accepted for ${r.leg ? `leg ${r.leg}` : 'this swap'}; see the engine message below.`;
      return `${r.leg ? `Leg ${r.leg}` : 'The swap'}${r.legPart && r.legPart !== 'other' ? ` (${r.legPart})` : ''} is not accepted by the engine; see its message below.`;
  }
}

const capitalFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
