import { missingIndexIds } from '../../lib/builtinIndices';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import CurveSetSelector from '../../components/products/CurveSetSelector';
import { usePricingPreflight } from '../../components/products/PricingDateCheck';
import { curveEntity, curveSetEntity } from '../../lib/dateCoherence';
import { getSavedCurveSets } from '../../lib/storage/curveSets';
import {
  type BusinessDayConvention,
  BUSINESS_DAY_CONVENTIONS,
  CALENDARS,
  CPI_INTERPOLATION_TYPES,
  type CPIInterpolationType,
  type Curve,
  DATE_GENERATION_RULES,
  type Frequency,
  type IndexDef,
  type InflationIndexSpec,
  type InflationCurveConfig,
  type InflationCurveKind,
  type Period,
  type TimeUnit,
  TIME_UNITS,
  collectIndexRefIds,
} from '../../lib/types';
import { priceSwapsInflation } from '../../lib/api/swapsInflationPricingService';
import ProductResult from '../../components/products/ProductResult';
import { formatAmount, formatBp, formatPercent } from '../../components/products/productFormat';
import { curveBodyForApi, normalizeCurveForApi, normalizeIndexDefForApi } from '../../lib/api-normalizers';
import { buildInflationCurveSpec, buildInflationIndexSpec } from '../../lib/inflation-curves';
import { deriveInflationSwapName, inflationSwapStore, type InflationSwapRequest } from '../../lib/storage/inflationSwaps';
import type { StoredEntry } from '../../lib/storage/wrappedStore';
import ProductEditorShell from '../../components/products/ProductEditorShell';
import NumberField from '../../components/ui/NumberField';
import { ProductInputError, useProductEditor, type ProductSavePayload } from '../../components/products/useProductEditor';
import { isUuid, marketSelectionOf, pricedString, savedCurve } from '../../components/products/marketRefs';
import { businessIdOf, rowIdOf } from '../../components/products/entityIds';
import { addYears, spotDate } from '../../components/products/tradeDefaults';
import { buildSourceRefs } from '../../lib/storage/sourceRefs';
import { indexStore, storedToInflationIndexSpec, storedToRateIndexDef } from '../../lib/storage/indices';
import InflationIndexPicker from '../../components/curves/InflationIndexPicker';
import { entityUi } from '../../components/ui/entityUi';
import type { FlowColumn } from '../../components/products/CashFlowsTable';
import {
  CheckField,
  DayCountField,
  Field,
  FieldGrid,
  FlowsCard,
  FullRow,
  NotionalField,
  OptionSelect,
  PaymentFields,
  PriceBar,
  PricingContextCard,
  ScheduleFields,
  SubHeading,
  TradeLayout,
  TradeSection,
  usePriceRun,
  useTradeAsOf,
  type FlowsLeg,
} from '../../components/products/frame';

/** Inflation flows: the index fixing is an index level (a CPI), not a rate. */
const INFLATION_FLOW_COLUMNS: FlowColumn[] = [
  { key: 'payment_date', label: 'Payment date', kind: 'date' },
  { key: 'accrual_start_date', label: 'Accrual start', kind: 'date' },
  { key: 'accrual_end_date', label: 'Accrual end', kind: 'date' },
  { key: 'fixing_date', label: 'Fixing date', kind: 'date' },
  { key: 'index_fixing', label: 'Index fixing', kind: 'factor' },
  { key: 'spread', label: 'Spread (bp)', kind: 'rate' },
  { key: 'rate', label: 'Rate (%)', kind: 'rate' },
  { key: 'amount', label: 'Amount', kind: 'amount' },
  { key: 'discount', label: 'Discount factor', kind: 'factor' },
  { key: 'present_value', label: 'Present value', kind: 'amount' },
];

type InflationSwapKind = 'ZeroCoupon' | 'YearOnYear';
type SwapSide = 'Payer' | 'Receiver';

interface ScheduleParams {
  effectiveDate: string;
  terminationDate: string;
  calendar: string;
  frequency: string;
  convention: string;
  terminationDateConvention: string;
  dateGenerationRule: string;
}

interface InflationSwapResultData {
  npv?: number;
  fair_rate?: number;
  fair_spread?: number;
  fixed_leg_bps?: number;
  yoy_leg_bps?: number;
  fixed_leg_npv?: number;
  inflation_leg_npv?: number;
  yoy_leg_npv?: number;
  fixed_leg_flows?: Array<Record<string, unknown>>;
  inflation_leg_flows?: Array<Record<string, unknown>>;
  yoy_leg_flows?: Array<Record<string, unknown>>;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function toLocalDate(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  return /^\d{4}\/\d{2}\/\d{2}$/.test(value) ? value.replace(/\//g, '-') : value;
}

function scheduleToApi(schedule: ScheduleParams) {
  return {
    effective_date: schedule.effectiveDate,
    termination_date: schedule.terminationDate,
    calendar: schedule.calendar,
    frequency: schedule.frequency,
    convention: schedule.convention,
    termination_date_convention: schedule.terminationDateConvention,
    date_generation_rule: schedule.dateGenerationRule,
  };
}

function mapScheduleFromApi(raw: any, fallback: ScheduleParams): ScheduleParams {
  return {
    effectiveDate: toLocalDate(raw?.effective_date, fallback.effectiveDate),
    terminationDate: toLocalDate(raw?.termination_date, fallback.terminationDate),
    calendar: raw?.calendar || fallback.calendar,
    frequency: raw?.frequency || fallback.frequency,
    convention: raw?.convention || fallback.convention,
    terminationDateConvention: raw?.termination_date_convention || fallback.terminationDateConvention,
    dateGenerationRule: raw?.date_generation_rule || fallback.dateGenerationRule,
  };
}

function getPricingRates(pricing: Record<string, any> | undefined) {
  if (!pricing) return {};
  return isRecord(pricing.rates) ? pricing.rates : pricing;
}

function getPricingInflation(pricing: Record<string, any> | undefined) {
  if (!pricing) return {};
  return isRecord(pricing.inflation)
    ? pricing.inflation
    : {
        inflation_indices: pricing.inflation_indices,
        inflation_curves: pricing.inflation_curves,
      };
}

function inferInflationKind(curve: Curve | null): InflationCurveKind | null {
  if (curve?.inflation_curve?.kind) return curve.inflation_curve.kind;
  // A curve saved with its helpers at the top level (no inflation config):
  // the helper type tells the kind.
  const types = (curve?.points ?? []).map((p: any) => String(p?.point_type ?? ''));
  if (types.some(t => t.startsWith('ZeroCouponInflation'))) return 'ZeroInflation';
  if (types.some(t => t.startsWith('YearOnYearInflation'))) return 'YoYInflation';
  return null;
}

/** The inflation config of a curve, built from its own fields when it has none. */
function inflationConfigOf(curve: Curve, index: InflationIndexSpec | null): NonNullable<Curve['inflation_curve']> {
  if (curve.inflation_curve) return curve.inflation_curve;
  const first = ((curve.points ?? [])[0] as any)?.point ?? {};
  return {
    kind: inferInflationKind(curve) ?? 'ZeroInflation',
    index: index ?? undefined,
    day_counter: curve.day_counter,
    calendar: first.calendar ?? 'TARGET',
    business_day_convention: first.payment_convention ?? 'ModifiedFollowing',
    interpolator: curve.interpolator,
    allow_extrapolation: true,
    points: curve.points ?? [],
  } as unknown as NonNullable<Curve['inflation_curve']>;
}

function samePeriod(left: Period | null | undefined, right: Period | null | undefined): boolean {
  return left?.n === right?.n && left?.unit === right?.unit;
}

function addPeriod(date: Date, period: Period): Date | null {
  const next = new Date(date);
  if (!Number.isFinite(period.n)) return null;
  switch (period.unit) {
    case 'Days':
      next.setUTCDate(next.getUTCDate() + period.n);
      return next;
    case 'Weeks':
      next.setUTCDate(next.getUTCDate() + period.n * 7);
      return next;
    case 'Months':
      next.setUTCMonth(next.getUTCMonth() + period.n);
      return next;
    case 'Years':
      next.setUTCFullYear(next.getUTCFullYear() + period.n);
      return next;
    default:
      return null;
  }
}

function getRequiredInflationBaseFixingDate(index: InflationIndexSpec, referenceDate: string): string | null {
  const parsed = new Date(`${referenceDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  const lagged = addPeriod(parsed, { n: -(index.availability_lag?.n ?? 0), unit: index.availability_lag?.unit || 'Months' });
  if (!lagged) return null;

  const month = lagged.getUTCMonth();
  const year = lagged.getUTCFullYear();
  return `${year}-${String(month + 1).padStart(2, '0')}-01`;
}

async function resolveIndexDefs(ids: string[]): Promise<IndexDef[]> {
  if (ids.length === 0) return [];
  const savedSpecs = await indexStore.getAll();
  const result: IndexDef[] = [];
  const seen = new Set<string>();

  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const saved = savedSpecs.find(spec => spec.id === id);
    if (!saved) continue;
    const def = storedToRateIndexDef(saved);
    if (def) result.push(def);
  }

  return result;
}

function mapInflationCurveFromPricing(
  inflationCurveSpec: any,
  inflationIndexSpec: any,
  fallbackReferenceDate: string,
): Curve | null {
  if (!isRecord(inflationCurveSpec) || !isRecord(inflationIndexSpec)) return null;

  return {
    id: inflationCurveSpec.id || 'inflation',
    name: inflationCurveSpec.id || 'Inflation Curve',
    description: '',
    currency: inflationIndexSpec.currency || 'EUR',
    role: 'inflation',
    day_counter: inflationCurveSpec.day_counter || 'Actual365Fixed',
    interpolator: inflationCurveSpec.interpolator || 'Linear',
    bootstrap_trait: inflationCurveSpec.kind === 'YoYInflation' ? 'ZeroRate' : 'ZeroRate',
    reference_date: toLocalDate(inflationCurveSpec.reference_date, fallbackReferenceDate),
    points: [],
    discount_curve_id: inflationCurveSpec.discount_curve_id,
    inflation_curve: {
      kind: inflationCurveSpec.kind || 'ZeroInflation',
      index: inflationIndexSpec,
      calendar: inflationCurveSpec.calendar || 'TARGET',
      business_day_convention: inflationCurveSpec.business_day_convention || 'ModifiedFollowing',
      day_counter: inflationCurveSpec.day_counter || 'Actual365Fixed',
      interpolator: inflationCurveSpec.interpolator || 'Linear',
      allow_extrapolation: inflationCurveSpec.allow_extrapolation ?? true,
      bootstrap_accuracy: inflationCurveSpec.bootstrap_accuracy,
      points: Array.isArray(inflationCurveSpec.points) ? inflationCurveSpec.points : [],
    } as InflationCurveConfig,
    createdAt: '',
    updatedAt: '',
  };
}


export default function InflationSwap() {
  const ui = entityUi.inflationSwap;
  const { id } = useParams();
  const tradeAsOf = useTradeAsOf();
  // A chosen market snapshot fixes the As-Of to its date.
  const snap = tradeAsOf.snap;
  const asOfDate = tradeAsOf.asOf;
  const today = spotDate(asOfDate);
  const fiveYearsLater = addYears(today, 5);

  const [tradeKind, setTradeKind] = useState<InflationSwapKind>('ZeroCoupon');
  const [swapType, setSwapType] = useState<SwapSide>('Payer');

  const [curveSetId, setCurveSetId] = useState('');
  const [discountCurveId, setDiscountCurveId] = useState('');
  const [discountCurve, setDiscountCurve] = useState<Curve | null>(null);
  const [inflationCurveId, setInflationCurveId] = useState('');
  const [inflationCurve, setInflationCurve] = useState<Curve | null>(null);
  const [pricingInflationIndex, setPricingInflationIndex] = useState<InflationIndexSpec | null>(null);

  const [notional, setNotional] = useState(1000000);
  const [includeFlows, setIncludeFlows] = useState(true);
  const [observationLag, setObservationLag] = useState<Period>({ n: 3, unit: 'Months' });
  const [observationInterpolation, setObservationInterpolation] = useState<CPIInterpolationType>('Linear');

  const [zcStartDate, setZcStartDate] = useState(today);
  const [zcMaturityDate, setZcMaturityDate] = useState(fiveYearsLater);
  const [zcFixedRate, setZcFixedRate] = useState(0.0215);
  const [zcFixedCalendar, setZcFixedCalendar] = useState('TARGET');
  const [zcFixedConvention, setZcFixedConvention] = useState<BusinessDayConvention>('ModifiedFollowing');
  const [zcDayCounter, setZcDayCounter] = useState('Actual365Fixed');
  const [adjustObservationDates, setAdjustObservationDates] = useState(false);
  const [zcInflationCalendar, setZcInflationCalendar] = useState('NullCalendar');
  const [zcInflationConvention, setZcInflationConvention] = useState<BusinessDayConvention>('Following');

  const [yoyFixedRate, setYoyFixedRate] = useState(0.0204);
  const [yoySpread, setYoySpread] = useState(0.0002);
  const [yoyFixedDayCounter, setYoyFixedDayCounter] = useState('Actual365Fixed');
  const [yoyDayCounter, setYoyDayCounter] = useState('Actual365Fixed');
  const [yoyPaymentCalendar, setYoyPaymentCalendar] = useState('TARGET');
  const [yoyPaymentConvention, setYoyPaymentConvention] = useState<BusinessDayConvention>('ModifiedFollowing');
  const [fixedSchedule, setFixedSchedule] = useState<ScheduleParams>({
    effectiveDate: today,
    terminationDate: fiveYearsLater,
    calendar: 'TARGET',
    frequency: 'Annual',
    convention: 'ModifiedFollowing',
    terminationDateConvention: 'ModifiedFollowing',
    dateGenerationRule: 'Forward',
  });
  const [yoySchedule, setYoySchedule] = useState<ScheduleParams>({
    effectiveDate: today,
    terminationDate: fiveYearsLater,
    calendar: 'TARGET',
    frequency: 'Annual',
    convention: 'ModifiedFollowing',
    terminationDateConvention: 'ModifiedFollowing',
    dateGenerationRule: 'Forward',
  });

  const run = usePriceRun<InflationSwapResultData>();
  const result = run.result;
  const [activeFlowTab, setActiveFlowTab] = useState<'fixed' | 'inflation'>('fixed');


  useEffect(() => {
    const selectedKind = inferInflationKind(inflationCurve);
    if (selectedKind === 'ZeroInflation' && tradeKind !== 'ZeroCoupon') {
      setTradeKind('ZeroCoupon');
    } else if (selectedKind === 'YoYInflation' && tradeKind !== 'YearOnYear') {
      setTradeKind('YearOnYear');
    }

    const curveObservationLag = inflationCurve?.inflation_curve?.index?.observation_lag;
    if (curveObservationLag?.n && curveObservationLag?.unit && !samePeriod(curveObservationLag, observationLag)) {
      setObservationLag(curveObservationLag);
    }
  }, [inflationCurve, observationLag, tradeKind]);

  // The index comes with the inflation curve when the curve carries one;
  // otherwise the first saved inflation index in the curve's currency.
  const keepLoadedIndex = useRef(false);
  useEffect(() => {
    if (keepLoadedIndex.current) {
      keepLoadedIndex.current = false;
      return;
    }
    if (inflationCurve?.inflation_curve?.index) {
      setPricingInflationIndex(inflationCurve.inflation_curve.index);
      return;
    }
    if (!inflationCurve) {
      setPricingInflationIndex(null);
      return;
    }
    void indexStore.getAll().then(all => {
      const specs = all
        .map(spec => storedToInflationIndexSpec(spec))
        .filter((spec): spec is InflationIndexSpec => !!spec);
      const pick = specs.find(spec => spec.currency === inflationCurve.currency) ?? specs[0] ?? null;
      setPricingInflationIndex(pick);
    });
  }, [inflationCurveId, inflationCurve]);

  // Put a saved swap into the form: terms from the record, the market
  // (curves, index) from what the trade prices on.
  const hydrate = async (entry: StoredEntry<InflationSwapRequest>, priced: Record<string, unknown> | null) => {
      const saved = entry.request;
      const defaultObservationLag: Period = { n: 3, unit: 'Months' };
      const sel = await marketSelectionOf(entry.sourceRefs, priced, ['nominal', 'inflation']);
      const nominalSaved = savedCurve(sel.curves.nominal ?? sel.curves.discount);
      const inflationSaved = savedCurve(sel.curves.inflation);
      const indexRow = pricedString(priced, 'inflation_index_id', 'inflationIndexId');
      const savedIndexId = entry.sourceRefs?.indexId ?? (indexRow ? await businessIdOf('index', indexRow) : null);
      const savedIndexSpec = savedIndexId
        ? (await indexStore.getAll()).map(x => (x.id === savedIndexId ? storedToInflationIndexSpec(x) : null)).find(Boolean) ?? null
        : null;
      const pricedPricing = (priced?.pricing ?? {}) as Record<string, any>;
      const inlineIndex = pricedPricing.inflation_index;
      run.reset();
      const pricing = isRecord(saved.pricing) ? saved.pricing : undefined;
      const rates = getPricingRates(pricing);
      const inflation = getPricingInflation(pricing);
      const curves = Array.isArray(rates.curves) ? rates.curves : [];
      const inflationCurves = Array.isArray(inflation.inflation_curves) ? inflation.inflation_curves : [];
      const inflationIndices = Array.isArray(inflation.inflation_indices) ? inflation.inflation_indices : [];
      const discount = curves.find((curve: any) => curve.id === 'discount') || curves[0];
      const inflationCurveSpec = inflationCurves[0];
      const inflationIndexSpec = inflationIndices[0];
      const trade = saved.swaps?.[0] as any;
      const zeroCouponTrade = trade?.zero_coupon_inflation_swap;
      const yoyTrade = trade?.year_on_year_inflation_swap;

      setIncludeFlows(Boolean(saved.include_flows));

      void discount;
      setCurveSetId(sel.curveSetId);
      setDiscountCurveId(nominalSaved?.id ?? '');
      setDiscountCurve(nominalSaved);
      const restoredInflationCurve = inflationSaved
        ?? mapInflationCurveFromPricing(inflationCurveSpec, inflationIndexSpec, pricing?.as_of_date || today);
      keepLoadedIndex.current = true;
      setInflationCurveId(restoredInflationCurve?.id ?? '');
      setInflationCurve(restoredInflationCurve);
      const restoredIndex = savedIndexSpec
        ?? (inlineIndex ? { ...(inflationIndexSpec ?? {}), id: inlineIndex.index_id, family_name: inlineIndex.body?.family_name, ...inlineIndex.body, currency: inlineIndex.currency } : null)
        ?? inflationIndexSpec
        ?? restoredInflationCurve?.inflation_curve?.index
        ?? null;
      setPricingInflationIndex(restoredIndex as InflationIndexSpec | null);

      if (zeroCouponTrade) {
        setTradeKind('ZeroCoupon');
        setSwapType(zeroCouponTrade.swap_type || 'Payer');
        setNotional(zeroCouponTrade.notional ?? zeroCouponTrade.nominal ?? 1000000);
        setObservationLag(zeroCouponTrade.observation_lag || defaultObservationLag);
        setObservationInterpolation(zeroCouponTrade.observation_interpolation || 'Linear');
        setZcStartDate(toLocalDate(zeroCouponTrade.start_date, today));
        setZcMaturityDate(toLocalDate(zeroCouponTrade.maturity_date, fiveYearsLater));
        setZcFixedRate(zeroCouponTrade.fixed_rate ?? 0.0215);
        setZcFixedCalendar(zeroCouponTrade.fixed_calendar || 'TARGET');
        setZcFixedConvention(zeroCouponTrade.fixed_convention || 'ModifiedFollowing');
        setZcDayCounter(zeroCouponTrade.day_counter || 'Actual365Fixed');
        setAdjustObservationDates(Boolean(zeroCouponTrade.adjust_observation_dates));
        setZcInflationCalendar(zeroCouponTrade.inflation_calendar || 'NullCalendar');
        setZcInflationConvention(zeroCouponTrade.inflation_convention || 'Following');
      } else if (yoyTrade) {
        setTradeKind('YearOnYear');
        setSwapType(yoyTrade.swap_type || 'Receiver');
        setNotional(yoyTrade.notional ?? yoyTrade.nominal ?? 1000000);
        setObservationLag(yoyTrade.observation_lag || defaultObservationLag);
        setObservationInterpolation(yoyTrade.observation_interpolation || 'Linear');
        setYoyFixedRate(yoyTrade.fixed_rate ?? 0.0204);
        setYoySpread(yoyTrade.spread ?? 0.0002);
        setYoyFixedDayCounter(yoyTrade.fixed_day_counter || 'Actual365Fixed');
        setYoyDayCounter(yoyTrade.yoy_day_counter || 'Actual365Fixed');
        setYoyPaymentCalendar(yoyTrade.payment_calendar || 'TARGET');
        setYoyPaymentConvention(yoyTrade.payment_convention || 'ModifiedFollowing');
        setFixedSchedule(prev => mapScheduleFromApi(yoyTrade.fixed_schedule, prev));
        setYoySchedule(prev => mapScheduleFromApi(yoyTrade.yoy_schedule, prev));
      }
  };

  const validationError = useMemo(() => {
    if (!discountCurve) return 'Discounting curve is required.';
    if (!inflationCurve) return 'Inflation curve is required.';
    if (!pricingInflationIndex?.id) return 'Inflation index is required.';
    const kind = inferInflationKind(inflationCurve);
    if (tradeKind === 'ZeroCoupon' && kind !== 'ZeroInflation') {
      return 'Select a Zero Inflation curve for zero-coupon inflation swaps.';
    }
    if (tradeKind === 'YearOnYear' && kind !== 'YoYInflation') {
      return 'Select a YoY Inflation curve for year-on-year inflation swaps.';
    }
    if (tradeKind === 'YearOnYear' && pricingInflationIndex && inflationCurve?.reference_date) {
      const requiredFixingDate = getRequiredInflationBaseFixingDate(pricingInflationIndex, inflationCurve.reference_date);
      if (requiredFixingDate) {
        const hasBaseFixing = (pricingInflationIndex.fixings || []).some(
          (fixing) => fixing?.date === requiredFixingDate && Number.isFinite(fixing?.value),
        );
        if (!hasBaseFixing) {
          return `Selected YoY inflation index is missing the required base fixing for ${requiredFixingDate}. Add it in Market Data -> Indices or use an inline definition with that fixing.`;
        }
      }
    }
    if (tradeKind === 'ZeroCoupon' && zcStartDate >= zcMaturityDate) {
      return 'Maturity date must be after start date.';
    }
    if (tradeKind === 'YearOnYear' && fixedSchedule.effectiveDate >= fixedSchedule.terminationDate) {
      return 'Fixed leg termination date must be after effective date.';
    }
    if (tradeKind === 'YearOnYear' && yoySchedule.effectiveDate >= yoySchedule.terminationDate) {
      return 'YoY leg termination date must be after effective date.';
    }
    if (!Number.isFinite(notional) || notional <= 0) {
      return 'Notional must be greater than 0.';
    }
    if (!Number.isFinite(observationLag.n) || observationLag.n < 0) {
      return 'Observation lag must be zero or positive.';
    }
    return null;
  }, [discountCurve, fixedSchedule.effectiveDate, fixedSchedule.terminationDate, inflationCurve, notional, observationLag.n, pricingInflationIndex?.id, tradeKind, yoySchedule.effectiveDate, yoySchedule.terminationDate, zcMaturityDate, zcStartDate]);


  const secondaryFlowLabel = tradeKind === 'ZeroCoupon' ? 'Inflation' : 'YoY';

  // Map a portal-shaped curve (id, day_counter, points, interpolator,
  // bootstrap_trait, reference_date) onto the orchestrator's inline
  // CurveRef (which forbids extra fields). Role tagged via ``body.role``
  // so the backend picks nominal vs inflation. Points pass through
  // normalizeCurvePointForApi so the legacy
  // ``tenor_number``/``tenor_time_unit`` shape becomes
  // ``tenor: {n, unit}``; ``quote_id`` is forwarded unresolved
  // (the orchestrator's market-data resolution substitutes the value).
  const toThinACurve = (curve: Curve, role: 'nominal' | 'inflation'): any => {
    const normalized = normalizeCurveForApi({
      id: curve.id,
      day_counter: curve.day_counter,
      reference_date: curve.reference_date || asOfDate,
      points: curve.points,
    });
    const out: Record<string, any> = {
      name: curve.id || curve.name || role,
      points: normalized.points,
    };
    if (curve.currency) out.currency = curve.currency;
    if (curve.day_counter) out.day_counter = curve.day_counter;
    if (curve.reference_date || asOfDate) out.reference_date = curve.reference_date || asOfDate;
    out.body = curveBodyForApi(curve, role);
    return out;
  };

  // Build the top-level inline ``inflation_index`` (InflationIndexRef).
  // InflationIndexRef forbids extra fields and requires ``name`` or
  // ``index_id`` (plus the ``body`` JSONB with family/frequency/lags/
  // fixings the engine consumes verbatim — the inflation-index body
  // does NOT flow through market data).
  const toThinAInflationIndex = (
    spec: InflationIndexSpec,
    currency: string | undefined,
  ): Record<string, any> => {
    return {
      name: spec.family_name || spec.id,
      index_id: spec.id,
      currency: currency || spec.currency,
      day_counter: spec.day_counter,
      body: {
        family_name: spec.family_name,
        frequency: spec.frequency,
        calendar: spec.calendar,
        day_counter: spec.day_counter,
        availability_lag: spec.availability_lag,
        observation_lag: spec.observation_lag,
        interpolated: spec.interpolated,
        revised: spec.revised,
        ...(spec.kind ? { kind: spec.kind } : {}),
        ...(spec.underlying_zero_index_id ? { underlying_zero_index_id: spec.underlying_zero_index_id } : {}),
        ...(Array.isArray(spec.fixings) ? { fixings: spec.fixings } : {}),
      },
    };
  };

  // Inline POST body for ``POST /v1/price/swaps/inflation``. The
  // flat trade body uses the engine-canonical nested
  // ``swaps[].zero_coupon_inflation_swap`` / ``year_on_year_inflation_swap``
  // shape (the backend accepts both; the nested form preserves the
  // per-trade conventions the portal authors today) plus role-tagged
  // top-level curves + top-level inflation_index. The
  // InflationSwapPriceRequest validator requires ≥ 2 entries in
  // ``curves`` (nominal first; inflation second) and an
  // ``inflation_index`` ref when ``swap`` is set inline.
  // Caveat: the nominal curve must extend past the trade's longest
  // cashflow — the CurveSetSelector lets the user pick any saved curve;
  // we forward its points verbatim. An under-spec'd curve surfaces as
  // ``engine_upstream_error`` (visible failure, not silent).
  const buildThinARequest = async (): Promise<Record<string, any>> => {
    if (!discountCurve) throw new Error('Please select a discounting curve.');
    if (!inflationCurve) throw new Error('Please select an inflation curve.');
    if (!pricingInflationIndex) throw new Error('Inflation index is missing.');

    // Build the inflation curve directly from the portal's
    // ``inflation_curve`` config, forwarding ``quote_id`` unresolved
    // (the orchestrator's market-data resolution substitutes).
    const pricingInflationCurve: Curve = {
      ...inflationCurve,
      discount_curve_id: 'discount',
      reference_date: inflationCurve.reference_date || asOfDate,
      inflation_curve: {
        ...inflationConfigOf(inflationCurve, pricingInflationIndex),
        index: {
          ...(pricingInflationIndex || inflationConfigOf(inflationCurve, null).index),
          currency: inflationCurve.currency,
          kind: inferInflationKind(inflationCurve) || inflationConfigOf(inflationCurve, null).kind,
        },
      },
    };
    const inflationConfig = pricingInflationCurve.inflation_curve!;
    const inflationKind = inflationConfig.kind;
    const inflationIndexId = inflationConfig.index?.id;
    const inflationDiscountCurveId = pricingInflationCurve.discount_curve_id || 'discount';
    // Forward each helper wrapper as-is — quote_id stays unresolved,
    // and YoY helpers get the per-point ``nominal_curve_id`` link to the
    // role-tagged nominal curve (the orchestrator translator reads this
    // off the inflation helper rather than the curve body).
    const thinAInflationPoints = (inflationConfig.points || []).map((wrapper: any) => ({
      point_type: wrapper.point_type,
      point: {
        ...wrapper.point,
        ...(inflationKind === 'YoYInflation' && !wrapper.point?.nominal_curve_id
          ? { nominal_curve_id: inflationDiscountCurveId }
          : {}),
      },
    }));

    const thinAInflationCurve: Record<string, any> = {
      name: pricingInflationCurve.id || 'inflation',
      currency: inflationCurve.currency,
      day_counter: inflationConfig.day_counter || inflationCurve.day_counter,
      reference_date: pricingInflationCurve.reference_date,
      points: thinAInflationPoints,
      body: {
        role: 'inflation',
        kind: inflationKind,
        calendar: inflationConfig.calendar,
        business_day_convention: inflationConfig.business_day_convention,
        interpolator: inflationConfig.interpolator,
        allow_extrapolation: inflationConfig.allow_extrapolation,
        ...(inflationConfig.bootstrap_accuracy !== undefined
          ? { bootstrap_accuracy: inflationConfig.bootstrap_accuracy } : {}),
        ...(inflationDiscountCurveId ? { discount_curve_id: inflationDiscountCurveId } : {}),
        ...(inflationIndexId ? { index_id: inflationIndexId } : {}),
      },
    };

    const nominalIndexIds = collectIndexRefIds(discountCurve.points || []);
    const resolvedIndices = await resolveIndexDefs(nominalIndexIds);
    const missingIds = missingIndexIds(nominalIndexIds, resolvedIndices);
    if (missingIds.length > 0) {
      throw new Error(`Selected discount curve references missing indices: ${missingIds.join(', ')}. Add them in Market Data -> Indices.`);
    }

    // The trade body's ``inflation_index_id`` is the engine-side string
    // identifier — same id the ``inflation_index`` ref carries below.
    const swap_inflation_index_id = inflationIndexId || pricingInflationIndex.id;

    const trade_inner = tradeKind === 'ZeroCoupon'
      ? {
          zero_coupon_inflation_swap: {
            swap_type: swapType,
            notional,
            start_date: zcStartDate,
            maturity_date: zcMaturityDate,
            fixed_calendar: zcFixedCalendar,
            fixed_convention: zcFixedConvention,
            day_counter: zcDayCounter,
            fixed_rate: zcFixedRate,
            inflation_index_id: swap_inflation_index_id,
            observation_lag: observationLag,
            observation_interpolation: observationInterpolation,
            adjust_observation_dates: adjustObservationDates,
            inflation_calendar: zcInflationCalendar,
            inflation_convention: zcInflationConvention,
          },
        }
      : {
          year_on_year_inflation_swap: {
            swap_type: swapType,
            notional,
            fixed_schedule: scheduleToApi(fixedSchedule),
            fixed_rate: yoyFixedRate,
            fixed_day_counter: yoyFixedDayCounter,
            yoy_schedule: scheduleToApi(yoySchedule),
            inflation_index_id: swap_inflation_index_id,
            observation_lag: observationLag,
            observation_interpolation: observationInterpolation,
            spread: yoySpread,
            yoy_day_counter: yoyDayCounter,
            payment_calendar: yoyPaymentCalendar,
            payment_convention: yoyPaymentConvention,
          },
        };

    return {
      swap: {
        swap_kind: tradeKind === 'ZeroCoupon' ? 'zero_coupon' : 'year_on_year',
        swaps: [trade_inner],
      },
      curves: [toThinACurve(discountCurve, 'nominal'), thinAInflationCurve],
      inflation_index: toThinAInflationIndex(pricingInflationIndex, inflationCurve.currency),
      as_of: asOfDate,
      // "Return the cash flows": the result then carries both legs' flows.
      include_flows: includeFlows,
      // ``resolvedIndices`` (rate-index defs the nominal curve references)
      // is captured here so the backend can wire the per-trade
      // fixing-index reference, but the orchestrator's inline
      // validator forbids extra fields at the envelope root — the indices
      // ride through ``body.indices`` on the nominal curve, not the root.
      // For today the discount curve typically references no indices for
      // the inflation route (rates side), so this list stays empty.
    };
  };

  const buildRequest = async (): Promise<InflationSwapRequest> => {
    if (!discountCurve) throw new Error('Please select a discounting curve.');
    if (!inflationCurve) throw new Error('Please select an inflation curve.');

    // quote_ids reach the orchestrator UNRESOLVED (server-side market-data
    // resolution pulls the value); inline points pass through.
    const resolvedDiscountCurve = [{
      id: 'discount',
      day_counter: discountCurve.day_counter,
      interpolator: discountCurve.interpolator,
      bootstrap_trait: discountCurve.bootstrap_trait,
      reference_date: discountCurve.reference_date || asOfDate,
      points: discountCurve.points,
    }];

    const nominalIndexIds = collectIndexRefIds(discountCurve.points || []);
    const resolvedIndices = await resolveIndexDefs(nominalIndexIds);
    const missingIds = missingIndexIds(nominalIndexIds, resolvedIndices);
    if (missingIds.length > 0) {
      throw new Error(`Selected discount curve references missing indices: ${missingIds.join(', ')}. Add them in Market Data -> Indices.`);
    }

    const pricingInflationCurve: Curve = {
      ...inflationCurve,
      discount_curve_id: 'discount',
      reference_date: inflationCurve.reference_date || asOfDate,
      inflation_curve: {
        ...inflationConfigOf(inflationCurve, pricingInflationIndex),
        index: {
          ...(pricingInflationIndex || inflationConfigOf(inflationCurve, null).index),
          currency: inflationCurve.currency,
          kind: inferInflationKind(inflationCurve) || inflationConfigOf(inflationCurve, null).kind,
        },
      },
    };
    const inflationIndexSpec = buildInflationIndexSpec(pricingInflationCurve);
    const inflationCurveSpec = buildInflationCurveSpec(pricingInflationCurve, asOfDate);

    return {
      pricing: {
        as_of_date: asOfDate,
        curves: resolvedDiscountCurve.map(normalizeCurveForApi),
        ...(resolvedIndices.length > 0 ? { indices: resolvedIndices.map(normalizeIndexDefForApi) } : {}),
        inflation_indices: [inflationIndexSpec],
        inflation_curves: [inflationCurveSpec],
      },
      swaps: tradeKind === 'ZeroCoupon'
        ? [{
            zero_coupon_inflation_swap: {
              swap_type: swapType,
              notional,
              start_date: zcStartDate,
              maturity_date: zcMaturityDate,
              fixed_calendar: zcFixedCalendar,
              fixed_convention: zcFixedConvention,
              day_counter: zcDayCounter,
              fixed_rate: zcFixedRate,
              inflation_index_id: inflationIndexSpec.id,
              observation_lag: observationLag,
              observation_interpolation: observationInterpolation,
              adjust_observation_dates: adjustObservationDates,
              inflation_calendar: zcInflationCalendar,
              inflation_convention: zcInflationConvention,
            },
            discounting_curve: 'discount',
            inflation_curve: inflationCurveSpec.id,
          }]
        : [{
            year_on_year_inflation_swap: {
              swap_type: swapType,
              notional,
              fixed_schedule: scheduleToApi(fixedSchedule),
              fixed_rate: yoyFixedRate,
              fixed_day_counter: yoyFixedDayCounter,
              yoy_schedule: scheduleToApi(yoySchedule),
              inflation_index_id: inflationIndexSpec.id,
              observation_lag: observationLag,
              observation_interpolation: observationInterpolation,
              spread: yoySpread,
              yoy_day_counter: yoyDayCounter,
              payment_calendar: yoyPaymentCalendar,
              payment_convention: yoyPaymentConvention,
            },
            discounting_curve: 'discount',
            inflation_curve: inflationCurveSpec.id,
          }],
      include_flows: includeFlows,
    };
  };

  // What Save writes: the form record, and the priced request with the
  // nominal and inflation curves and the saved index referenced by id (an
  // index that is not saved stays inline in the priced request).
  const build = async (): Promise<ProductSavePayload<InflationSwapRequest>> => {
    if (validationError) throw new ProductInputError(validationError);
    const request = await buildRequest();
    let thin: Record<string, any>;
    try {
      thin = await buildThinARequest();
    } catch (err) {
      throw new ProductInputError(err instanceof Error ? err.message : String(err));
    }
    const nominal = discountCurve as Curve;
    const infl = inflationCurve as Curve;
    const curves = [
      isUuid(nominal.id) ? { curve_id: nominal.id, role: 'nominal' } : thin.curves[0],
      isUuid(infl.id) ? { curve_id: infl.id, role: 'inflation' } : thin.curves[1],
    ];
    const indexRow = pricingInflationIndex?.id ? await rowIdOf('index', pricingInflationIndex.id) : null;
    return {
      form: request,
      priced: {
        ...(thin.swap as Record<string, unknown>),
        pricing: {
          curves,
          ...(indexRow ? { inflation_index_id: indexRow } : { inflation_index: thin.inflation_index }),
        },
      },
      sourceRefs: buildSourceRefs({
        curveSetId,
        curves: [
          { role: 'nominal', curveId: discountCurveId },
          { role: 'inflation', curveId: inflationCurveId },
        ],
        indexId: indexRow ? pricingInflationIndex?.id : undefined,
      }),
    };
  };

  const editor = useProductEditor<InflationSwapRequest>({
    store: inflationSwapStore,
    routeId: id,
    basePath: '/products/inflation-swaps',
    pricedIdKey: 'swapsInflationId',
    deriveName: deriveInflationSwapName,
    hydrate,
    build,
  });

  const handlePrice = async () => {
    if (validationError) {
      run.fail(validationError);
      return;
    }

    run.start();

    try {
      // Price-arm selection. A saved swap
      // (appGraph present) prices by-reference: a minimal {swap_id, as_of}
      // body, and the orchestrator loads the trade + curves + index
      // server-side — so we skip the local curve/index build entirely. An
      // unsaved swap prices inline: the flat trade body + role-tagged
      // top-level curves + the top-level inflation_index envelope.
      const request = editor.byReference && editor.pricedId
        ? { swap_id: editor.pricedId, as_of: asOfDate, include_flows: includeFlows }
        : { ...(await buildThinARequest()), include_flows: includeFlows };
      const body = snap.withSnapshot(request);
      const response = await priceSwapsInflation(body, asOfDate);
      const ok = response.success && response.data?.swaps?.[0];
      run.finish({
        request: body,
        durationMs: response.duration_ms,
        requestId: response.requestId,
        result: ok ? response.data!.swaps![0] : null,
        error: ok ? null : response.error || 'Pricing failed',
        errorInfo: ok ? undefined : response.errorInfo,
      });
      if (ok) setActiveFlowTab('fixed');
    } catch (err) {
      run.fail(err instanceof Error ? err.message : 'Pricing failed');
    }
  };



  const syncScheduleDate = (field: 'effectiveDate' | 'terminationDate', value: string) => {
    setFixedSchedule(prev => ({ ...prev, [field]: value }));
    setYoySchedule(prev => ({ ...prev, [field]: value }));
  };

  // Pre-flight date check: inputs dated after the As-Of hold the price click
  // (with "Set As-Of to <date>" / "Price anyway"); old inline curves get a note.
  const preflight = usePricingPreflight({
    asOf: asOfDate,
    entities: [
      curveSetEntity(getSavedCurveSets().find(cs => cs.id === curveSetId)),
      curveEntity(discountCurve),
      curveEntity(inflationCurve),
    ],
    onSetAsOf: tradeAsOf.setAsOf,
    price: handlePrice,
  });

  const flowLegs: FlowsLeg[] = result
    ? [
        { key: 'fixed', label: 'Fixed leg', flows: (result.fixed_leg_flows || []) as Array<Record<string, unknown>>, columns: INFLATION_FLOW_COLUMNS },
        {
          key: 'inflation',
          label: `${secondaryFlowLabel} leg`,
          flows: (tradeKind === 'ZeroCoupon' ? result.inflation_leg_flows || [] : result.yoy_leg_flows || []) as Array<Record<string, unknown>>,
          // A zero-coupon inflation leg pays the index ratio: it has no coupon rate or spread (the API sends 0).
          columns: tradeKind === 'ZeroCoupon' ? INFLATION_FLOW_COLUMNS.filter(c => c.key !== 'rate' && c.key !== 'spread') : INFLATION_FLOW_COLUMNS,
        },
      ]
    : [];

  return (
    <ProductEditorShell
      editor={editor}
      singular={ui.singular}
      plural={ui.plural}
      subtitle="Zero-coupon or year-on-year inflation swap"
      basePath="/products/inflation-swaps"
      entityPath="/v1/swaps/inflation"
      namePlaceholder="Swap name…"
      productSlug="inflation-swaps"
      lastRun={run}
    >
      <TradeLayout
        inputs={
          <>
            <PricingContextCard asOf={tradeAsOf} preflight={preflight.panel}>
              <Field label="Discount curve">
                <CurveSetSelector
                  asOf={asOfDate}
                  label=""
                  curveRole="discount"
                  curveSetId={curveSetId}
                  curveId={discountCurveId}
                  onChangeCurveSet={(nextCurveSetId) => setCurveSetId(nextCurveSetId)}
                  onChangeCurve={(nextCurveId, curve) => {
                    setDiscountCurveId(nextCurveId);
                    setDiscountCurve(curve);
                  }}
                />
              </Field>
              <Field label="Inflation curve">
                <CurveSetSelector
                  asOf={asOfDate}
                  label=""
                  curveRole="inflation"
                  curveSetId={curveSetId}
                  curveId={inflationCurveId}
                  onChangeCurveSet={(nextCurveSetId) => setCurveSetId(nextCurveSetId)}
                  onChangeCurve={(nextCurveId, curve) => {
                    setInflationCurveId(nextCurveId);
                    setInflationCurve(curve);
                  }}
                />
              </Field>
              {inflationCurve && pricingInflationIndex ? (
                <FullRow>
                  <InflationIndexPicker
                    value={pricingInflationIndex}
                    currency={inflationCurve.currency}
                    kind={inferInflationKind(inflationCurve) ?? 'ZeroInflation'}
                    onChange={setPricingInflationIndex}
                    label="Inflation index"
                    helperText="By default this comes from the selected inflation curve. You can keep it inline or switch to a saved Market Data index definition."
                  />
                  <p className="mt-2 text-xs text-fg-muted" data-testid="infl-index-summary">
                    Index {pricingInflationIndex.id} · curve kind {inferInflationKind(inflationCurve) ?? '—'} · {inflationCurve.currency}
                  </p>
                </FullRow>
              ) : null}
            </PricingContextCard>

            <TradeSection title="Trade terms">
              <FieldGrid>
                <Field label="Trade type" htmlFor="infl-kind">
                  <OptionSelect
                    id="infl-kind"
                    value={tradeKind}
                    options={['ZeroCoupon', 'YearOnYear']}
                    labels={{ ZeroCoupon: 'Zero Coupon Inflation Swap', YearOnYear: 'Year-on-Year Inflation Swap' }}
                    onChange={v => setTradeKind(v as InflationSwapKind)}
                  />
                </Field>
                <Field label="Direction" htmlFor="infl-side">
                  <OptionSelect
                    id="infl-side"
                    value={swapType}
                    options={['Payer', 'Receiver']}
                    labels={{ Payer: 'Payer (pays fixed, receives inflation)', Receiver: 'Receiver (receives fixed, pays inflation)' }}
                    onChange={v => setSwapType(v as SwapSide)}
                  />
                </Field>
                <NotionalField id="infl-notional" currency={discountCurve?.currency} value={notional} onChange={v => setNotional(v ?? 0)} />
                {tradeKind === 'ZeroCoupon' ? (
                  <Field label="Fixed rate (%)" htmlFor="infl-rate">
                    <NumberField id="infl-rate" unit="%" value={zcFixedRate} onChange={v => setZcFixedRate(v ?? 0)} />
                  </Field>
                ) : (
                  <>
                    <Field label="Fixed rate (%)" htmlFor="infl-yoy-rate">
                      <NumberField id="infl-yoy-rate" unit="%" value={yoyFixedRate} onChange={v => setYoyFixedRate(v ?? 0)} />
                    </Field>
                    <Field label="Spread (bp)" htmlFor="infl-yoy-spread">
                      <NumberField id="infl-yoy-spread" unit="bp" value={yoySpread} onChange={v => setYoySpread(v ?? 0)} />
                    </Field>
                  </>
                )}
                <Field label="Observation lag" htmlFor="infl-lag-n">
                  <div className="grid grid-cols-2 gap-2">
                    <NumberField id="infl-lag-n" integer value={observationLag.n} onChange={v => setObservationLag(prev => ({ ...prev, n: v ?? 0 }))} />
                    <OptionSelect id="infl-lag-unit" value={observationLag.unit} options={TIME_UNITS} onChange={v => setObservationLag(prev => ({ ...prev, unit: v as TimeUnit }))} />
                  </div>
                </Field>
                <Field label="Observation interpolation" htmlFor="infl-interp">
                  <OptionSelect id="infl-interp" value={observationInterpolation} options={CPI_INTERPOLATION_TYPES} onChange={v => setObservationInterpolation(v as CPIInterpolationType)} />
                </Field>
              </FieldGrid>
              <CheckField id="includeInflationFlows" checked={includeFlows} onChange={setIncludeFlows}>
                Return the cash flows
              </CheckField>
            </TradeSection>

            {tradeKind === 'ZeroCoupon' ? (
              <TradeSection title="Schedule">
                <FieldGrid>
                  <ScheduleFields
                    idPrefix="infl-zc"
                    show={{ calendar: false, convention: false }}
                    value={{ start: zcStartDate, end: zcMaturityDate }}
                    onChange={patch => {
                      if (patch.start !== undefined) setZcStartDate(patch.start);
                      if (patch.end !== undefined) setZcMaturityDate(patch.end);
                    }}
                  />
                  <DayCountField id="infl-zc-dc" label="Fixed leg day count" value={zcDayCounter} onChange={setZcDayCounter} />
                  <Field label="Fixed leg calendar" htmlFor="infl-zc-fixed-cal">
                    <OptionSelect id="infl-zc-fixed-cal" value={zcFixedCalendar} options={CALENDARS} onChange={setZcFixedCalendar} />
                  </Field>
                  <Field label="Fixed leg adjustment" htmlFor="infl-zc-fixed-bdc">
                    <OptionSelect id="infl-zc-fixed-bdc" value={zcFixedConvention} options={BUSINESS_DAY_CONVENTIONS} onChange={v => setZcFixedConvention(v as BusinessDayConvention)} />
                  </Field>
                  <Field label="Inflation leg calendar" htmlFor="infl-zc-infl-cal">
                    <OptionSelect id="infl-zc-infl-cal" value={zcInflationCalendar} options={CALENDARS} onChange={setZcInflationCalendar} />
                  </Field>
                  <Field label="Inflation leg adjustment" htmlFor="infl-zc-infl-bdc">
                    <OptionSelect id="infl-zc-infl-bdc" value={zcInflationConvention} options={BUSINESS_DAY_CONVENTIONS} onChange={v => setZcInflationConvention(v as BusinessDayConvention)} />
                  </Field>
                  <Field label="Observation dates">
                    <CheckField id="infl-zc-adjust-obs" checked={adjustObservationDates} onChange={setAdjustObservationDates}>
                      Adjust observation dates
                    </CheckField>
                  </Field>
                </FieldGrid>
              </TradeSection>
            ) : (
              <TradeSection title="Schedule">
                <FieldGrid>
                  <ScheduleFields
                    idPrefix="infl-yoy"
                    show={{ frequency: false, calendar: false, convention: false, terminationConvention: false, rule: false }}
                    value={{ start: fixedSchedule.effectiveDate, end: fixedSchedule.terminationDate }}
                    onChange={patch => {
                      if (patch.start !== undefined) syncScheduleDate('effectiveDate', patch.start);
                      if (patch.end !== undefined) syncScheduleDate('terminationDate', patch.end);
                    }}
                  />
                  <PaymentFields idPrefix="infl-yoy" convention={yoyPaymentConvention} onConvention={v => setYoyPaymentConvention(v as BusinessDayConvention)} calendar={yoyPaymentCalendar} onCalendar={setYoyPaymentCalendar} />
                </FieldGrid>
                <SubHeading>Fixed leg</SubHeading>
                <FieldGrid cols={4}>
                  <ScheduleFields
                    idPrefix="infl-fixed"
                    rules={DATE_GENERATION_RULES}
                    show={{}}
                    value={{
                      start: fixedSchedule.effectiveDate,
                      end: fixedSchedule.terminationDate,
                      frequency: fixedSchedule.frequency,
                      calendar: fixedSchedule.calendar,
                      convention: fixedSchedule.convention,
                      terminationConvention: fixedSchedule.terminationDateConvention,
                      rule: fixedSchedule.dateGenerationRule,
                    }}
                    onChange={patch =>
                      setFixedSchedule(prev => ({
                        ...prev,
                        ...(patch.frequency !== undefined ? { frequency: patch.frequency as Frequency } : {}),
                        ...(patch.calendar !== undefined ? { calendar: patch.calendar } : {}),
                        ...(patch.convention !== undefined ? { convention: patch.convention } : {}),
                        ...(patch.terminationConvention !== undefined ? { terminationDateConvention: patch.terminationConvention } : {}),
                        ...(patch.rule !== undefined ? { dateGenerationRule: patch.rule } : {}),
                      }))
                    }
                    hideDates
                  />
                  <DayCountField id="infl-yoy-fixed-dc" value={yoyFixedDayCounter} onChange={setYoyFixedDayCounter} />
                </FieldGrid>
                <SubHeading>YoY leg</SubHeading>
                <FieldGrid cols={4}>
                  <ScheduleFields
                    idPrefix="infl-yoyleg"
                    rules={DATE_GENERATION_RULES}
                    value={{
                      start: yoySchedule.effectiveDate,
                      end: yoySchedule.terminationDate,
                      frequency: yoySchedule.frequency,
                      calendar: yoySchedule.calendar,
                      convention: yoySchedule.convention,
                      terminationConvention: yoySchedule.terminationDateConvention,
                      rule: yoySchedule.dateGenerationRule,
                    }}
                    onChange={patch =>
                      setYoySchedule(prev => ({
                        ...prev,
                        ...(patch.frequency !== undefined ? { frequency: patch.frequency as Frequency } : {}),
                        ...(patch.calendar !== undefined ? { calendar: patch.calendar } : {}),
                        ...(patch.convention !== undefined ? { convention: patch.convention } : {}),
                        ...(patch.terminationConvention !== undefined ? { terminationDateConvention: patch.terminationConvention } : {}),
                        ...(patch.rule !== undefined ? { dateGenerationRule: patch.rule } : {}),
                      }))
                    }
                    hideDates
                  />
                  <DayCountField id="infl-yoy-dc" value={yoyDayCounter} onChange={setYoyDayCounter} />
                </FieldGrid>
              </TradeSection>
            )}

            <PriceBar
              onPrice={preflight.requestPrice}
              loading={run.loading}
              blockers={validationError ? [validationError] : []}
              heldReason={preflight.heldReason}
              unsavedEdits={editor.edited && Boolean(editor.pricedId)}
              durationMs={run.durationMs}
              requestId={run.requestId}
              pricedAt={run.pricedAt}
              lastRequest={run.request}
              requestFileName={`inflation-swap-request-${asOfDate}`}
            />
          </>
        }
        results={
          <ProductResult
            loading={run.loading}
            error={run.error}
            errorInfo={run.errorInfo}
            durationMs={run.durationMs}
            snapshot={snap.pricedSnapshot}
            hasResult={Boolean(result)}
            emptyHint="Set the inflation swap inputs and click Price."
            npv={formatAmount(result?.npv, discountCurve?.currency)}
            npvNote={`Value to this side (${swapType === 'Payer' ? 'pays fixed, receives inflation' : 'receives fixed, pays inflation'}); positive is in your favour.`}
            metrics={[
              { label: 'Fair rate', value: formatPercent(result?.fair_rate) },
              ...(tradeKind === 'YearOnYear' ? [{ label: 'Fair spread', value: formatBp(result?.fair_spread) }] : []),
              { label: 'Fixed leg NPV', value: formatAmount(result?.fixed_leg_npv, discountCurve?.currency) },
              {
                label: `${secondaryFlowLabel} leg NPV`,
                value: formatAmount(tradeKind === 'ZeroCoupon' ? result?.inflation_leg_npv : result?.yoy_leg_npv, discountCurve?.currency),
              },
              { label: 'Fixed leg BPS (per 1 bp)', value: formatAmount(result?.fixed_leg_bps, discountCurve?.currency) },
              // The engine returns no BPS for the inflation leg of a zero-coupon swap: no row then.
              ...(tradeKind === 'YearOnYear'
                ? [{ label: `${secondaryFlowLabel} leg BPS (per 1 bp)`, value: formatAmount(result?.yoy_leg_bps, discountCurve?.currency) }]
                : []),
            ]}
          />
        }
        detail={
          result && includeFlows ? (
            <FlowsCard
              fileName={`inflation-swap-${tradeKind.toLowerCase()}-flows`}
              legs={flowLegs}
              activeKey={activeFlowTab}
              onActiveKey={k => setActiveFlowTab(k as 'fixed' | 'inflation')}
            />
          ) : null
        }
      />
    </ProductEditorShell>
  );
}
