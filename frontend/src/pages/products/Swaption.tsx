import { missingIndexIds } from '../../lib/builtinIndices';
import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import CurveSetSelector from '../../components/products/CurveSetSelector';
import { usePricingPreflight } from '../../components/products/PricingDateCheck';
import { curveEntity, curveSetEntity, volSurfaceEntity, withDate, partitionByDate } from '../../lib/dateCoherence';
import { getSavedCurveSets } from '../../lib/storage/curveSets';
import ProductResult from '../../components/products/ProductResult';
import IndexPicker from '../../components/curves/IndexPicker';
import { AnyCurvePoint, Curve, IndexDef, IndexRef, CALENDARS, BUSINESS_DAY_CONVENTIONS, collectIndexRefIds } from '../../lib/types';
import { priceSwaption } from '../../lib/api/swaptionPricingService';
import { curveBodyForApi, normalizeCurveForApi, normalizeIndexDefForApi } from '../../lib/api-normalizers';
import { toInlineIndexRef } from '../../lib/api/inlineIndexRef';
import { indexStore, storedToRateIndexDef } from '../../lib/storage/indices';
import { SwaptionRequest, deriveSwaptionName, swaptionStore } from '../../lib/storage/swaptions';
import type { StoredEntry } from '../../lib/storage/wrappedStore';
import ProductEditorShell from '../../components/products/ProductEditorShell';
import { ProductInputError, useProductEditor, type ProductSavePayload } from '../../components/products/useProductEditor';
import { curveRefOrInline, marketSelectionOf, pricedString, savedCurve } from '../../components/products/marketRefs';
import { businessIdOf, rowIdOf } from '../../components/products/entityIds';
import { addYears, defaultRateIndex, nextWeekday, spotDate } from '../../components/products/tradeDefaults';
import { buildSourceRefs } from '../../lib/storage/sourceRefs';
import { VolSurfaceSpec, getVolSurfaces, getVolSurfaceResolutionMode, resolveVolSurfaceSnapshot } from '../../lib/storage/volSurfaces';
import { buildSwaptionVolWirePayload, VolSurfacePayloadError } from '../../lib/storage/volSurfacePayload';
import { getSwaptionModelById, getSwaptionModels, SwaptionModelRecord } from '../../lib/storage/swaptionModels';
import NumberField from '../../components/ui/NumberField';
import { formatAmount, formatBp, formatPercent } from '../../components/products/productFormat';
import { entityUi } from '../../components/ui/entityUi';
import {
  DatedSelect,
  DayCountField,
  Field,
  FieldGrid,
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
  inputClass,
  usePriceRun,
  useTradeAsOf,
} from '../../components/products/frame';

type SwapType = 'Payer' | 'Receiver';
type ExerciseType = 'European' | 'Bermudan' | 'American';
type SettlementType = 'Physical' | 'Cash';
type VolatilityType = 'Normal' | 'Lognormal' | 'ShiftedLognormal';
type IrModelType = 'Black' | 'ShiftedBlack' | 'Bachelier' | 'HullWhiteLattice';
type ModelParamMode = 'Explicit' | 'Calibrate';
type UnderlyingType = 'IborSwap' | 'OisSwap';
type SettlementMethod = 'PhysicalOTC' | 'PhysicalCleared' | 'ParYieldCurve' | 'CollateralizedCashPrice';

interface ScheduleParams {
  calendar: string;
  effectiveDate: string;
  terminationDate: string;
  frequency: string;
  convention: string;
  terminationDateConvention: string;
  dateGenerationRule: string;
}

interface FixedLegParams {
  notional: number;
  rate: number;
  dayCounter: string;
  paymentConvention: string;
  schedule: ScheduleParams;
}

interface FloatingLegParams {
  notional: number;
  spread: number;
  dayCounter: string;
  paymentConvention: string;
  fixingDays: number;
  inArrears: boolean;
  schedule: ScheduleParams;
}

interface OvernightLegParams {
  notional: number;
  spread: number;
  dayCounter: string;
  paymentConvention: string;
  paymentCalendar: string;
  paymentLag: number;
  averagingMethod: string;
  lookbackDays: number;
  lockoutDays: number;
  applyObservationShift: boolean;
  telescopicValueDates: boolean;
  schedule: ScheduleParams;
}

interface SwaptionResultData {
  npv?: number;
  implied_volatility?: number;
  atm_forward?: number;
  annuity?: number;
  delta?: number;
  vega?: number;
  dv01?: number;
  gamma?: number;
  theta?: number;
}

const FREQUENCIES = ['Annual', 'Semiannual', 'Quarterly', 'Monthly'];
const EXERCISE_TYPES: ExerciseType[] = ['European', 'Bermudan', 'American'];
const SETTLEMENT_TYPES: SettlementType[] = ['Physical', 'Cash'];
// QuantLib's Settlement::checkTypeAndMethodConsistency (the backend enforces it).
const SETTLEMENT_METHODS: Record<SettlementType, SettlementMethod[]> = {
  Physical: ['PhysicalOTC', 'PhysicalCleared'],
  Cash: ['CollateralizedCashPrice', 'ParYieldCurve'],
};

/** Bermudan / American swaptions price only on a Hull-White lattice model. */
function exerciseModelError(exercise: string, model: string): string | null {
  if (exercise !== 'European' && model !== 'HullWhiteLattice') {
    return `${exercise} exercise needs a HullWhiteLattice model (Black / Bachelier price European exercise only). `
      + 'Pick HullWhiteLattice under Volatility & Model.';
  }
  return null;
}
const VOL_TYPES: VolatilityType[] = ['Normal', 'Lognormal', 'ShiftedLognormal'];
const MODEL_TYPES: IrModelType[] = ['Black', 'ShiftedBlack', 'Bachelier', 'HullWhiteLattice'];

async function resolveIndexDefs(ids: string[]): Promise<IndexDef[]> {
  if (ids.length === 0) return [];
  const savedSpecs = await indexStore.getAll();
  const result: IndexDef[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const saved = savedSpecs.find(s => s.id === id);
    if (!saved) continue;
    const def = storedToRateIndexDef(saved);
    if (def) result.push(def);
  }
  return result;
}

function collectIndexIdsFromCurves(curves: Array<{ points?: AnyCurvePoint[] }>): string[] {
  const allPoints = curves.flatMap(c => c.points || []);
  return collectIndexRefIds(allPoints);
}

/**
 * Legacy surfaces (older imports) may carry `quote_source:'quote_book'`
 * with a grid of quote ids that used to be resolved from browser storage;
 * unresolved cells went on the wire as NaN. Browser storage is no longer a
 * pricing input, so such a surface is refused with an actionable message.
 */
function legacyQuoteBookGridGuard(spec: VolSurfaceSpec | undefined) {
  if (spec && spec.quote_source === 'quote_book' && spec.quote_ids?.length) {
    throw new Error(
      `Vol surface "${spec.id}" takes its grid from browser Quote Book quotes, which no longer price. `
      + 'Open it in the Vol Workbench, enter the vol grid and save.',
    );
  }
  return spec?.grid;
}

function getSwaptionVolBase(vol: any): any {
  if (!vol || typeof vol !== 'object') return undefined;
  // New schema shape:
  // vol.payload.payload_type = SwaptionVolConstantSpec
  // vol.payload.payload.base = { ... }
  const nestedBase = vol?.payload?.payload?.base;
  if (nestedBase && typeof nestedBase === 'object') return nestedBase;
  // Backward compatibility with previously saved portal payloads.
  const legacyBase = vol?.payload?.base;
  return legacyBase && typeof legacyBase === 'object' ? legacyBase : undefined;
}

function deriveSwapIndexId(indexId: string, indices: IndexDef[], underlyingType: UnderlyingType, surface?: VolSurfaceSpec): string {
  const explicit = (surface as any)?.swap_index_id as string | undefined;
  if (explicit && explicit.trim().length > 0) return explicit.trim();

  if (underlyingType === 'OisSwap') {
    return `${indexId}_OIS`;
  }

  const idx = indices.find(i => i.id === indexId);
  const currency = (idx?.currency || indexId.split('_')[0] || 'USD').toUpperCase();
  const tenorN = idx?.tenor?.n;
  const tenorUnit = idx?.tenor?.unit;
  const unitCodeMap: Record<string, string> = {
    Days: 'D',
    Weeks: 'W',
    Months: 'M',
    Years: 'Y',
  };
  if (typeof tenorN === 'number' && tenorN > 0 && tenorUnit && unitCodeMap[tenorUnit]) {
    return `${currency}_SWAP_${tenorN}${unitCodeMap[tenorUnit]}`;
  }

  const tenorFromId = indexId.match(/(\d+[DWMY])$/i)?.[1]?.toUpperCase();
  if (tenorFromId) {
    return `${currency}_SWAP_${tenorFromId}`;
  }
  return `${currency}_SWAP_6M`;
}

function parseBermudanExerciseDates(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/\r?\n|,/)
        .map((v) => v.trim())
        .filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(v))
    )
  ).sort((a, b) => a.localeCompare(b));
}

// Weekend-skip business-day add. Used to compute leg effective dates from
// (exercise + index.fixing_days) without a backend round-trip. Holidays are
// not handled — if `src/lib/` ever gains a calendar-aware BD-roller, swap
// this out and pass the index's calendar through. Until then, holiday-edge
// trades require the user to hand-edit the leg effective_date after the
// auto-bump (the backend rejects with a clear "spot_days mismatch" error).
function addBusinessDaysWeekendSkip(isoDate: string, days: number): string | null {
  if (!isoDate) return null;
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  const out = new Date(ms);
  let remaining = Math.max(0, Math.floor(days));
  while (remaining > 0) {
    out.setUTCDate(out.getUTCDate() + 1);
    const dow = out.getUTCDay();
    if (dow !== 0 && dow !== 6) remaining--;
  }
  // Guard the days===0 path: if the anchor itself is a weekend, roll forward.
  while (out.getUTCDay() === 0 || out.getUTCDay() === 6) {
    out.setUTCDate(out.getUTCDate() + 1);
  }
  return out.toISOString().split('T')[0];
}

export default function Swaption() {
  const { id } = useParams();
  const ui = entityUi.swaption;
  const tradeAsOf = useTradeAsOf();
  // A chosen market snapshot fixes the As-Of to its date.
  const snap = tradeAsOf.snap;
  const asOfDate = tradeAsOf.asOf;
  const loadedExerciseAnchor = useRef<string | null>(null);
  const oneYearLater = nextWeekday(addYears(asOfDate, 1));
  const sixYearsLater = addYears(spotDate(oneYearLater), 5);

  const [exerciseType, setExerciseType] = useState<ExerciseType>('European');
  const [settlementType, setSettlementType] = useState<SettlementType>('Physical');
  const [settlementMethod, setSettlementMethod] = useState<SettlementMethod>('PhysicalOTC');
  const [exerciseDate, setExerciseDate] = useState(oneYearLater);
  const [bermudanExerciseDatesRaw, setBermudanExerciseDatesRaw] = useState('');

  const [curveSetId, setCurveSetId] = useState('');
  const [discountCurveId, setDiscountCurveId] = useState('');
  const [discountCurve, setDiscountCurve] = useState<Curve | null>(null);
  const [forecastCurveId, setForecastCurveId] = useState('');
  const [forecastCurve, setForecastCurve] = useState<Curve | null>(null);
  const [useSameCurve, setUseSameCurve] = useState(true);

  const [swapType, setSwapType] = useState<SwapType>('Payer');
  const [underlyingType, setUnderlyingType] = useState<UnderlyingType>('IborSwap');
  const [indexRef, setIndexRef] = useState<IndexRef>({ id: 'EURIBOR_6M' });
  const [fixedLeg, setFixedLeg] = useState<FixedLegParams>({
    notional: 1000000,
    rate: 0.025,
    dayCounter: 'Thirty360',
    paymentConvention: 'ModifiedFollowing',
    schedule: {
      calendar: 'TARGET',
      effectiveDate: oneYearLater,
      terminationDate: sixYearsLater,
      frequency: 'Annual',
      convention: 'ModifiedFollowing',
      terminationDateConvention: 'ModifiedFollowing',
      dateGenerationRule: 'Forward',
    },
  });
  const [floatingLeg, setFloatingLeg] = useState<FloatingLegParams>({
    notional: 1000000,
    spread: 0,
    dayCounter: 'Actual360',
    paymentConvention: 'ModifiedFollowing',
    fixingDays: 2,
    inArrears: false,
    schedule: {
      calendar: 'TARGET',
      effectiveDate: oneYearLater,
      terminationDate: sixYearsLater,
      frequency: 'Semiannual',
      convention: 'ModifiedFollowing',
      terminationDateConvention: 'ModifiedFollowing',
      dateGenerationRule: 'Forward',
    },
  });
  const [overnightLeg, setOvernightLeg] = useState<OvernightLegParams>({
    notional: 1000000,
    spread: 0,
    dayCounter: 'Actual360',
    paymentConvention: 'ModifiedFollowing',
    paymentCalendar: 'TARGET',
    paymentLag: 2,
    averagingMethod: 'Compound',
    lookbackDays: -1,
    lockoutDays: 0,
    applyObservationShift: false,
    telescopicValueDates: false,
    schedule: {
      calendar: 'TARGET',
      effectiveDate: oneYearLater,
      terminationDate: sixYearsLater,
      frequency: 'Annual',
      convention: 'ModifiedFollowing',
      terminationDateConvention: 'ModifiedFollowing',
      dateGenerationRule: 'Forward',
    },
  });

  const [volId, setVolId] = useState('swaptvol');
  const [volType, setVolType] = useState<VolatilityType>('Normal');
  const [volatility, setVolatility] = useState(0.005);
  const [volDayCounter, setVolDayCounter] = useState('Actual365Fixed');
  const [volCalendar, setVolCalendar] = useState('TARGET');
  const [volConvention, setVolConvention] = useState('ModifiedFollowing');
  const [volDisplacement, setVolDisplacement] = useState(0.0);
  const [volSurfaces, setVolSurfaces] = useState<VolSurfaceSpec[]>([]);
  const [selectedVolSurfaceId, setSelectedVolSurfaceId] = useState<string>('');
  const [useSurfaceGrid, setUseSurfaceGrid] = useState(true);

  const [modelId, setModelId] = useState('swaptmodel');
  const [modelType, setModelType] = useState<IrModelType>('Bachelier');
  const exerciseModelProblem = exerciseModelError(exerciseType, modelType);
  const [modelParamMode, setModelParamMode] = useState<ModelParamMode>('Explicit');
  const [hwA, setHwA] = useState(0.03);
  const [hwSigma, setHwSigma] = useState(0.01);
  const [latticeSteps, setLatticeSteps] = useState(60);
  const [swaptionModels, setSwaptionModels] = useState<SwaptionModelRecord[]>([]);
  const [bermudanModelSource, setBermudanModelSource] = useState<'inline' | 'saved'>('inline');
  const [selectedSavedModelId, setSelectedSavedModelId] = useState('');

  // Cached `fixing_days` for the currently-selected float index. Sourced
  // synchronously by the auto-bump useEffect that keeps leg.effectiveDate
  // aligned with `exercise + spot_days BD`. Loaded from the async index
  // store whenever `indexRef.id` changes; null until the first resolution
  // completes (the bump effect falls back to 2 in that window).
  const [floatIndexFixingDays, setFloatIndexFixingDays] = useState<number | null>(null);

  const run = usePriceRun<SwaptionResultData>();
  const usingStoredSurface = selectedVolSurfaceId.trim().length > 0;
  const selectedSurfaceShape = (
    usingStoredSurface
      ? (volSurfaces.find(s => s.id === selectedVolSurfaceId)?.base?.shape || 'Constant')
      : 'Constant'
  );
  const surfaceProvidesGrid = usingStoredSurface && selectedSurfaceShape !== 'Constant';

  // Put a saved swaption into the form: terms from the record, the market
  // (curves, saved surface, saved model) from what the trade prices on.
  const hydrate = async (entry: StoredEntry<SwaptionRequest>, priced: Record<string, unknown> | null) => {
        const saved = entry.request;
        const sel = await marketSelectionOf(entry.sourceRefs, priced, ['discount', 'forward']);
        const surfaceRow = pricedString(priced, 'vol_surface_id', 'volSurfaceId');
        const savedSurface = entry.sourceRefs?.volSurfaceId ?? (surfaceRow ? await businessIdOf('vol_surface', surfaceRow) : null);
        const modelRow = pricedString(priced, 'swaption_model_id', 'swaptionModelId', 'model_id');
        const savedModel = entry.sourceRefs?.swaptionModelId ?? (modelRow ? await businessIdOf('swaption_model', modelRow) : null);
        setSelectedVolSurfaceId(savedSurface ?? '');
        if (savedModel) {
          setBermudanModelSource('saved');
          setSelectedSavedModelId(savedModel);
        }
        run.reset();
        const request = saved;
        const samplePricing = request?.pricing || {};
        const sampleSwaption = request?.swaptions?.[0]?.swaption || {};
        const isOisSwap = sampleSwaption?.underlying_type === 'OisSwap';
        const sampleSwap = sampleSwaption?.underlying || sampleSwaption?.underlying_swap || {};
        const sampleFixed = sampleSwap.fixed_leg || {};
        const sampleFloat = sampleSwap.floating_leg || {};
        const sampleOvernight = sampleSwap.overnight_leg || {};
        const requestCurves = Array.isArray(samplePricing.curves) ? samplePricing.curves : [];
        const discount = requestCurves.find((c: any) => c.id === 'discount') || requestCurves[0];
        const forward = requestCurves.find((c: any) => c.id === 'forward') || requestCurves[1];
        const vol = Array.isArray(samplePricing.vol_surfaces) ? samplePricing.vol_surfaces[0] : null;
        const model = Array.isArray(samplePricing.models) ? samplePricing.models[0] : null;

        if (sampleSwaption.exercise_type) setExerciseType(sampleSwaption.exercise_type);
        const loadedSettlement: SettlementType = sampleSwaption.settlement_type === 'Cash' ? 'Cash' : 'Physical';
        setSettlementType(loadedSettlement);
        setSettlementMethod(
          SETTLEMENT_METHODS[loadedSettlement].includes(sampleSwaption.settlement_method)
            ? sampleSwaption.settlement_method
            : SETTLEMENT_METHODS[loadedSettlement][0],
        );
        if (sampleSwaption.exercise_date) setExerciseDate(sampleSwaption.exercise_date);
        if (Array.isArray(sampleSwaption.exercise_dates) && sampleSwaption.exercise_dates.length > 0) {
          setBermudanExerciseDatesRaw(sampleSwaption.exercise_dates.join('\n'));
        }
        if (sampleSwap.swap_type) setSwapType(sampleSwap.swap_type);
        if (isOisSwap) setUnderlyingType('OisSwap');
        if (!isOisSwap && sampleFloat.index?.id) setIndexRef({ id: sampleFloat.index.id });
        if (isOisSwap && sampleOvernight.index?.id) setIndexRef({ id: sampleOvernight.index.id });

        const disc = savedCurve(sel.curves.discount);
        const fwd = savedCurve(sel.curves.forward ?? sel.curves.forwarding);
        setCurveSetId(sel.curveSetId);
        setDiscountCurveId(disc?.id ?? '');
        setDiscountCurve(disc);
        setUseSameCurve(!fwd || fwd.id === disc?.id);
        setForecastCurveId(fwd && fwd.id !== disc?.id ? fwd.id : '');
        setForecastCurve(fwd && fwd.id !== disc?.id ? fwd : null);
        void discount;
        void forward;
        setFixedLeg({
          notional: sampleFixed.notional || fixedLeg.notional,
          rate: sampleFixed.rate ?? fixedLeg.rate,
          dayCounter: sampleFixed.day_counter || fixedLeg.dayCounter,
          paymentConvention: sampleFixed.payment_convention || fixedLeg.paymentConvention,
          schedule: {
            calendar: sampleFixed?.schedule?.calendar || fixedLeg.schedule.calendar,
            effectiveDate: sampleFixed?.schedule?.effective_date || fixedLeg.schedule.effectiveDate,
            terminationDate: sampleFixed?.schedule?.termination_date || fixedLeg.schedule.terminationDate,
            frequency: sampleFixed?.schedule?.frequency || fixedLeg.schedule.frequency,
            convention: sampleFixed?.schedule?.convention || fixedLeg.schedule.convention,
            terminationDateConvention: sampleFixed?.schedule?.termination_date_convention || fixedLeg.schedule.terminationDateConvention,
            dateGenerationRule: sampleFixed?.schedule?.date_generation_rule || fixedLeg.schedule.dateGenerationRule,
          },
        });
        if (!isOisSwap) {
          setFloatingLeg({
            notional: sampleFloat.notional || floatingLeg.notional,
            spread: sampleFloat.spread || floatingLeg.spread,
            dayCounter: sampleFloat.day_counter || floatingLeg.dayCounter,
            paymentConvention: sampleFloat.payment_convention || floatingLeg.paymentConvention,
            fixingDays: sampleFloat.fixing_days ?? floatingLeg.fixingDays,
            inArrears: sampleFloat.in_arrears ?? floatingLeg.inArrears,
            schedule: {
              calendar: sampleFloat?.schedule?.calendar || floatingLeg.schedule.calendar,
              effectiveDate: sampleFloat?.schedule?.effective_date || floatingLeg.schedule.effectiveDate,
              terminationDate: sampleFloat?.schedule?.termination_date || floatingLeg.schedule.terminationDate,
              frequency: sampleFloat?.schedule?.frequency || floatingLeg.schedule.frequency,
              convention: sampleFloat?.schedule?.convention || floatingLeg.schedule.convention,
              terminationDateConvention: sampleFloat?.schedule?.termination_date_convention || floatingLeg.schedule.terminationDateConvention,
              dateGenerationRule: sampleFloat?.schedule?.date_generation_rule || floatingLeg.schedule.dateGenerationRule,
            },
          });
        }
        if (isOisSwap) {
          setOvernightLeg({
            notional: sampleOvernight.notional || overnightLeg.notional,
            spread: sampleOvernight.spread || overnightLeg.spread,
            dayCounter: sampleOvernight.day_counter || overnightLeg.dayCounter,
            paymentConvention: sampleOvernight.payment_convention || overnightLeg.paymentConvention,
            paymentCalendar: sampleOvernight.payment_calendar || overnightLeg.paymentCalendar,
            paymentLag: sampleOvernight.payment_lag ?? overnightLeg.paymentLag,
            averagingMethod: sampleOvernight.averaging_method || overnightLeg.averagingMethod,
            lookbackDays: sampleOvernight.lookback_days ?? overnightLeg.lookbackDays,
            lockoutDays: sampleOvernight.lockout_days ?? overnightLeg.lockoutDays,
            applyObservationShift: sampleOvernight.apply_observation_shift ?? overnightLeg.applyObservationShift,
            telescopicValueDates: sampleOvernight.telescopic_value_dates ?? overnightLeg.telescopicValueDates,
            schedule: {
              calendar: sampleOvernight?.schedule?.calendar || overnightLeg.schedule.calendar,
              effectiveDate: sampleOvernight?.schedule?.effective_date || overnightLeg.schedule.effectiveDate,
              terminationDate: sampleOvernight?.schedule?.termination_date || overnightLeg.schedule.terminationDate,
              frequency: sampleOvernight?.schedule?.frequency || overnightLeg.schedule.frequency,
              convention: sampleOvernight?.schedule?.convention || overnightLeg.schedule.convention,
              terminationDateConvention: sampleOvernight?.schedule?.termination_date_convention || overnightLeg.schedule.terminationDateConvention,
              dateGenerationRule: sampleOvernight?.schedule?.date_generation_rule || overnightLeg.schedule.dateGenerationRule,
            },
          });
        }

        const volBase = getSwaptionVolBase(vol);
        if (vol?.id) setVolId(vol.id);
        if (volBase?.volatility_type) setVolType(volBase.volatility_type);
        if (volBase?.constant_vol !== undefined) setVolatility(volBase.constant_vol);
        if (volBase?.day_counter) setVolDayCounter(volBase.day_counter);
        if (volBase?.calendar) setVolCalendar(volBase.calendar);
        if (volBase?.business_day_convention) setVolConvention(volBase.business_day_convention);
        if (volBase?.displacement !== undefined) setVolDisplacement(volBase.displacement);

        if (model?.id) setModelId(model.id);
        if (model?.payload?.model_type) setModelType(model.payload.model_type);
        if (model?.payload?.param_mode) setModelParamMode(model.payload.param_mode);
        if (typeof model?.payload?.hw_a === 'number') setHwA(model.payload.hw_a);
        if (typeof model?.payload?.hw_sigma === 'number') setHwSigma(model.payload.hw_sigma);
        if (typeof model?.payload?.lattice_steps === 'number') setLatticeSteps(model.payload.lattice_steps);
        // The effective-date auto-bump must not rewrite a loaded trade's dates.
        loadedExerciseAnchor.current =
          (Array.isArray(sampleSwaption.exercise_dates) && sampleSwaption.exercise_dates[0]) || sampleSwaption.exercise_date || null;
  };

  useEffect(() => {
    setVolSurfaces(getVolSurfaces());
    const models = getSwaptionModels();
    setSwaptionModels(models);
    if (models.length > 0 && !selectedSavedModelId) {
      setSelectedSavedModelId(models[0].id);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!indexRef.id) {
      setFloatIndexFixingDays(null);
      return () => { cancelled = true; };
    }
    resolveIndexDefs([indexRef.id]).then((defs) => {
      if (cancelled) return;
      const def = defs[0];
      setFloatIndexFixingDays(typeof def?.fixing_days === 'number' ? def.fixing_days : null);
    });
    return () => { cancelled = true; };
  }, [indexRef.id]);

  // Auto-bump the underlying-swap effective dates to `exercise + spot_days BD`
  // whenever the exercise input changes. Mirrors common trading-screen behaviour and keeps
  // the wire payload's `BD-roll(exercise, spot_days) == effective_date`
  // assertion satisfied without a per-trade spot_days override field.
  // Bermudan: uses the earliest date in the Bermudan exercise list (the list
  // is already pre-sorted by `parseBermudanExerciseDates`, but `[0]` reads
  // the earliest defensively). Manual overrides after the bump are respected
  // because each setter compares against `prev.schedule.effectiveDate`
  // before issuing a setState — a hand-edit only re-bumps if the user also
  // changes the exercise date afterwards. Holiday boundaries are not
  // handled (weekend-skip only); the user fixes those by hand on backend
  // rejection.
  useEffect(() => {
    const spotDays = floatIndexFixingDays ?? 2;
    let exerciseAnchor = exerciseDate;
    if (exerciseType === 'Bermudan') {
      const dates = parseBermudanExerciseDates(bermudanExerciseDatesRaw);
      exerciseAnchor = dates[0] || exerciseDate;
    }
    if (!exerciseAnchor) return;
    if (loadedExerciseAnchor.current !== null) {
      if (exerciseAnchor === loadedExerciseAnchor.current) return;
      loadedExerciseAnchor.current = null;
    }
    const rolled = addBusinessDaysWeekendSkip(exerciseAnchor, spotDays);
    if (!rolled) return;
    setFixedLeg((prev) =>
      prev.schedule.effectiveDate === rolled
        ? prev
        : { ...prev, schedule: { ...prev.schedule, effectiveDate: rolled } }
    );
    setFloatingLeg((prev) =>
      prev.schedule.effectiveDate === rolled
        ? prev
        : { ...prev, schedule: { ...prev.schedule, effectiveDate: rolled } }
    );
    setOvernightLeg((prev) =>
      prev.schedule.effectiveDate === rolled
        ? prev
        : { ...prev, schedule: { ...prev.schedule, effectiveDate: rolled } }
    );
  }, [exerciseDate, exerciseType, bermudanExerciseDatesRaw, floatIndexFixingDays]);

  useEffect(() => {
    if (!selectedVolSurfaceId) return;
    const surface = volSurfaces.find(s => s.id === selectedVolSurfaceId);
    if (!surface) return;
    setVolId(surface.id);
    setVolType(surface.base?.volatility_type || 'Normal');
    setVolatility(surface.base?.constant_vol ?? volatility);
    if (surface.base?.day_counter) setVolDayCounter(surface.base.day_counter);
    if (surface.base?.calendar) setVolCalendar(surface.base.calendar);
    if (surface.base?.business_day_convention) setVolConvention(surface.base.business_day_convention);
    if (surface.base?.displacement !== undefined) setVolDisplacement(surface.base.displacement);
  }, [selectedVolSurfaceId, volSurfaces]);

  useEffect(() => {
    if (modelType === 'Bachelier') {
      setVolType('Normal');
    } else if (modelType === 'Black') {
      setVolType('Lognormal');
    } else if (modelType === 'ShiftedBlack') {
      setVolType('ShiftedLognormal');
    }
  }, [modelType]);

  useEffect(() => {
    if (exerciseType === 'Bermudan') {
      setModelType('HullWhiteLattice');
      if (!bermudanExerciseDatesRaw.trim()) {
        const second = new Date(Date.parse(oneYearLater) + 365 * 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10);
        setBermudanExerciseDatesRaw(`${oneYearLater}\n${second}`);
      }
    }
  }, [exerciseType, bermudanExerciseDatesRaw, oneYearLater]);

  useEffect(() => {
    if (bermudanModelSource !== 'saved' || !selectedSavedModelId) return;
    const saved = getSwaptionModelById(selectedSavedModelId);
    if (!saved) return;
    setModelId(saved.id);
    setModelType('HullWhiteLattice');
    setModelParamMode('Explicit');
    setHwA(saved.hw_a);
    setHwSigma(saved.hw_sigma);
  }, [bermudanModelSource, selectedSavedModelId]);

  const buildRequest = async (
    curves: any[],
    resolvedIndices: IndexDef[],
  ): Promise<SwaptionRequest> => {
    const surfaceBase = selectedVolSurfaceId ? volSurfaces.find(s => s.id === selectedVolSurfaceId) : undefined;
    const surfaceSnapshot = surfaceBase
      ? resolveVolSurfaceSnapshot(surfaceBase, asOfDate, getVolSurfaceResolutionMode())
      : null;
    const surface = surfaceBase && surfaceSnapshot
      ? {
          ...surfaceBase,
          base: { ...surfaceBase.base, ...surfaceSnapshot.base },
          expiries: surfaceSnapshot.expiries || surfaceBase.expiries,
          tenors: surfaceSnapshot.tenors || surfaceBase.tenors,
          grid: surfaceSnapshot.grid || surfaceBase.grid,
        }
      : surfaceBase;

    const resolveSurfaceGridFromQuotes = legacyQuoteBookGridGuard;

    const surfaceGrid = resolveSurfaceGridFromQuotes(surface);
    const surfaceWithGrid = surface ? { ...surface, grid: surfaceGrid || surface.grid } : surface;
    // The pricingAsOfDate must equal surface.base.reference_date in strict
    // mode (the engine applies the same rule
    // to /price-swaption). Mirror VolWorkbench.runSample so loading a stored
    // surface dated at calibration time and pricing it today doesn't trip
    // "Strict mode: pricing.as_of_date must equal vol referenceDate".
    const pricingAsOfDate = surfaceWithGrid?.base?.reference_date || asOfDate;

    // The page's manual "Constant Vol" input is allowed to override the saved
    // surface's `constant_vol` when the user unticks "Use surface grid value".
    // This override path is meaningful only for Constant-shape surfaces (for
    // AtmMatrix/SmileCube/SABR the σ comes from a grid the helper resolves,
    // and the UI hides the manual-σ input — see Volatility & Model card
    // below). For other shapes we forward the surface unchanged.
    const surfaceShape = (surfaceWithGrid?.base?.shape || 'Constant');
    const surfaceForWire = surfaceWithGrid && surfaceShape === 'Constant' && !useSurfaceGrid
      ? { ...surfaceWithGrid, base: { ...surfaceWithGrid.base, constant_vol: volatility } }
      : surfaceWithGrid;

    const swapIndexId = deriveSwapIndexId(indexRef.id, resolvedIndices, underlyingType, surface);
    const bermudanDates = parseBermudanExerciseDates(bermudanExerciseDatesRaw);
    // quote_ids reach the orchestrator UNRESOLVED (server-side market-data
    // resolution pulls the value); inline points pass through.
    const resolvedCurvesForApi = curves.map(normalizeCurveForApi);
    // Drop inflation curves and pointless curves before they hit
    // pricing.curves — they're bootstrapped by the engine
    // which throws "Empty list of points for term structure" inside
    // PricingRegistryBuilder.build(), failing before per-trade dispatch.
    // CurveSetSelector role-filters today so this is defensive, mirroring
    // VolWorkbench.runSample.
    const filteredCurvesForApi = resolvedCurvesForApi.filter((c: any) =>
      c?.role !== 'inflation' && Array.isArray(c?.points) && c.points.length > 0
    );

    // Quote-linked vol cells go as quote ids; the orchestrator resolves them
    // (no browser-side quote values).
    // Route the wire payload through the canonical helper so the envelope
    // matches surface.base.shape (Constant / AtmMatrix2D / SmileCube3D /
    // SabrParams). Inline-σ mode synthesizes a Constant shim so the call
    // site stays single-shape.
    let volSurfacePayload: any;
    try {
      if (surfaceForWire) {
        volSurfacePayload = buildSwaptionVolWirePayload(surfaceForWire, swapIndexId, pricingAsOfDate);
      } else {
        const inlineShim: VolSurfaceSpec = {
          id: volId,
          payload_type: 'SwaptionVolSpec',
          base: {
            reference_date: pricingAsOfDate,
            calendar: volCalendar,
            business_day_convention: volConvention,
            day_counter: volDayCounter,
            constant_vol: volatility,
            volatility_type: volType,
            shape: 'Constant',
            ...(volType === 'ShiftedLognormal' ? { displacement: volDisplacement } : {}),
          },
        } as VolSurfaceSpec;
        volSurfacePayload = buildSwaptionVolWirePayload(inlineShim, swapIndexId, pricingAsOfDate);
      }
    } catch (err) {
      if (err instanceof VolSurfacePayloadError) throw err;
      throw new Error(err instanceof Error ? err.message : 'Failed to build swaption vol payload');
    }

    // Non-Constant swaption vol surfaces (AtmMatrix / SmileCube / SabrParams)
    // wire a `swap_index_id` on the SwaptionVolSpec inner payload, which the
    // backend resolves against `pricing.swap_indices`. Pre-Step-2 the page
    // always emitted SwaptionVolConstantSpec — no swap_index_id, no registry
    // entry needed — so this block didn't exist. Now that the canonical
    // helper emits a real swap_index_id, register it here. Mirrors the
    // CMS-leg path in IrSwap.tsx.
    //
    // OisSwap underlying not handled here yet: deriveSwapIndexId returns an
    // `${index}_OIS` form for OIS, and the backend expects a different
    // swap-index `kind`. Surfacing OIS swaptions on non-Constant surfaces is
    // a follow-up; the existing OIS+Constant path is unaffected.
    const swaptionUsesSwapIndexRegistry = surfaceShape !== 'Constant';
    const selectedFloatIndexDef = resolvedIndices.find((d) => d.id === indexRef.id);
    // spot_days is an index convention, not a per-trade override. The backend
    // enforces `BD-roll(exercise, swap_index.spot_days) == swap.effective_date`,
    // which the auto-bump useEffect upstream keeps in sync as the user edits
    // the exercise date. The `?? 2` is defensive coverage for legacy index
    // records persisted before `fixing_days` was a saved field — not an
    // assumption that all indices are T+2.
    const swaptionSwapIndexDef = (swaptionUsesSwapIndexRegistry && underlyingType === 'IborSwap') ? {
      id: swapIndexId,
      kind: 'IborSwapIndex',
      spot_days: selectedFloatIndexDef?.fixing_days ?? 2,
      calendar: selectedFloatIndexDef?.calendar || fixedLeg.schedule.calendar || 'TARGET',
      business_day_convention: selectedFloatIndexDef?.business_day_convention || 'ModifiedFollowing',
      float_index_id: indexRef.id,
      fixed_leg: {
        fixed_frequency: fixedLeg.schedule.frequency,
        fixed_day_counter: fixedLeg.dayCounter,
        fixed_calendar: fixedLeg.schedule.calendar,
        fixed_bdc: fixedLeg.schedule.convention,
        fixed_term_bdc: fixedLeg.schedule.terminationDateConvention,
        fixed_date_rule: fixedLeg.schedule.dateGenerationRule,
        fixed_eom: false,
      },
      float_leg: {
        float_tenor: selectedFloatIndexDef?.tenor || { n: 6, unit: 'Months' },
        float_calendar: selectedFloatIndexDef?.calendar || 'TARGET',
        float_bdc: selectedFloatIndexDef?.business_day_convention || 'ModifiedFollowing',
        float_term_bdc: selectedFloatIndexDef?.business_day_convention || 'ModifiedFollowing',
        float_date_rule: 'Forward',
        float_eom: false,
      },
    } : null;

    const modelPayload: any = {
      model_type: modelType,
    };
    if (modelType === 'HullWhiteLattice') {
      modelPayload.param_mode = modelParamMode;
      modelPayload.hw_a = hwA;
      modelPayload.hw_sigma = hwSigma;
      modelPayload.lattice_steps = latticeSteps;
    }

    return ({
    pricing: {
      as_of_date: pricingAsOfDate,
      indices: resolvedIndices.map(normalizeIndexDefForApi),
      ...(swaptionSwapIndexDef ? { swap_indices: [swaptionSwapIndexDef] } : {}),
      curves: filteredCurvesForApi,
      vol_surfaces: [volSurfacePayload],
      models: [{
        id: modelId,
        payload_type: 'SwaptionModelSpec',
        payload: modelPayload,
      }],
    },
    swaptions: [{
      swaption: {
        exercise_type: exerciseType,
        settlement_type: settlementType,
        settlement_method: settlementMethod,
        ...(exerciseType === 'Bermudan'
          ? { exercise_dates: bermudanDates, exercise_date: bermudanDates[0] || exerciseDate }
          : { exercise_date: exerciseDate }),
        underlying_type: underlyingType === 'OisSwap' ? 'OisSwap' : 'VanillaSwap',
        underlying: underlyingType === 'OisSwap'
          ? {
              swap_type: swapType,
              fixed_leg: {
                notional: fixedLeg.notional,
                schedule: {
                  calendar: fixedLeg.schedule.calendar,
                  effective_date: fixedLeg.schedule.effectiveDate,
                  termination_date: fixedLeg.schedule.terminationDate,
                  frequency: fixedLeg.schedule.frequency,
                  convention: fixedLeg.schedule.convention,
                  termination_date_convention: fixedLeg.schedule.terminationDateConvention,
                  date_generation_rule: fixedLeg.schedule.dateGenerationRule,
                },
                rate: fixedLeg.rate,
                day_counter: fixedLeg.dayCounter,
                payment_convention: fixedLeg.paymentConvention,
              },
              overnight_leg: {
                notional: overnightLeg.notional,
                schedule: {
                  calendar: overnightLeg.schedule.calendar,
                  effective_date: overnightLeg.schedule.effectiveDate,
                  termination_date: overnightLeg.schedule.terminationDate,
                  frequency: overnightLeg.schedule.frequency,
                  convention: overnightLeg.schedule.convention,
                  termination_date_convention: overnightLeg.schedule.terminationDateConvention,
                  date_generation_rule: overnightLeg.schedule.dateGenerationRule,
                },
                index: { id: indexRef.id },
                spread: overnightLeg.spread,
                day_counter: overnightLeg.dayCounter,
                payment_convention: overnightLeg.paymentConvention,
                payment_calendar: overnightLeg.paymentCalendar,
                payment_lag: overnightLeg.paymentLag,
                averaging_method: overnightLeg.averagingMethod,
                lookback_days: overnightLeg.lookbackDays,
                lockout_days: overnightLeg.lockoutDays,
                apply_observation_shift: overnightLeg.applyObservationShift,
                telescopic_value_dates: overnightLeg.telescopicValueDates,
              },
            }
          : {
              swap_type: swapType,
              fixed_leg: {
                notional: fixedLeg.notional,
                schedule: {
                  calendar: fixedLeg.schedule.calendar,
                  effective_date: fixedLeg.schedule.effectiveDate,
                  termination_date: fixedLeg.schedule.terminationDate,
                  frequency: fixedLeg.schedule.frequency,
                  convention: fixedLeg.schedule.convention,
                  termination_date_convention: fixedLeg.schedule.terminationDateConvention,
                  date_generation_rule: fixedLeg.schedule.dateGenerationRule,
                },
                rate: fixedLeg.rate,
                day_counter: fixedLeg.dayCounter,
                payment_convention: fixedLeg.paymentConvention,
              },
              floating_leg: {
                notional: floatingLeg.notional,
                schedule: {
                  calendar: floatingLeg.schedule.calendar,
                  effective_date: floatingLeg.schedule.effectiveDate,
                  termination_date: floatingLeg.schedule.terminationDate,
                  frequency: floatingLeg.schedule.frequency,
                  convention: floatingLeg.schedule.convention,
                  termination_date_convention: floatingLeg.schedule.terminationDateConvention,
                  date_generation_rule: floatingLeg.schedule.dateGenerationRule,
                },
                index: { id: indexRef.id },
                spread: floatingLeg.spread,
                day_counter: floatingLeg.dayCounter,
                payment_convention: floatingLeg.paymentConvention,
                fixing_days: floatingLeg.fixingDays,
                in_arrears: floatingLeg.inArrears,
              },
            },
      },
      discounting_curve: 'discount',
      forwarding_curve: useSameCurve ? 'discount' : 'forward',
      volatility: surface?.id || volId,
      model: modelId,
    }],
  });
  };

  // Map a portal-shaped curve onto the orchestrator's inline CurveRef
  // (which forbids extra fields). Role tagged via ``body.role`` so the
  // backend picks the engine's discountingCurve vs forwardingCurve.
  // Points pass through normalizeCurvePointForApi so the legacy
  // ``tenor_number``/``tenor_time_unit`` shape becomes the canonical
  // ``tenor: {n, unit}``; ``quote_id`` is forwarded unresolved
  // (the orchestrator's market-data resolution substitutes the value).
  const toThinACurve = (curve: Curve, role: 'discount' | 'forwarding'): any => {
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

  // Build the top-level inline ``vol_surface`` (VolSurfaceRef).
  // VolSurfaceRef forbids extra fields and requires ``kind`` +
  // ``payload`` in inline mode. The orchestrator reads
  // ``payload.base`` directly, so the deep-nested wire shape
  // ``buildSwaptionVolWirePayload`` produces (``payload.payload.base``)
  // is **flattened** here: we lift ``base`` (and ``swap_index_id``) to
  // the top of ``payload``.
  //
  // Translation boundary: today the orchestrator only translates the
  // Constant-shape base-value path. Richer payloads (SmileCube /
  // SabrParams) are preserved-but-ignored downstream and already fall
  // back to the const vol via ``buildBase``.
  const toThinAVolSurface = (
    surfaceForWire: VolSurfaceSpec | undefined,
    swapIndexId: string,
    pricingAsOfDate: string,
  ): { name: string; kind: string; payload: Record<string, any> } => {
    let wirePayload: any;
    if (surfaceForWire) {
      wirePayload = buildSwaptionVolWirePayload(surfaceForWire, swapIndexId, pricingAsOfDate);
    } else {
      const inlineShim: VolSurfaceSpec = {
        id: volId,
        payload_type: 'SwaptionVolSpec',
        base: {
          reference_date: pricingAsOfDate,
          calendar: volCalendar,
          business_day_convention: volConvention,
          day_counter: volDayCounter,
          constant_vol: volatility,
          volatility_type: volType,
          shape: 'Constant',
          ...(volType === 'ShiftedLognormal' ? { displacement: volDisplacement } : {}),
        },
      } as VolSurfaceSpec;
      wirePayload = buildSwaptionVolWirePayload(inlineShim, swapIndexId, pricingAsOfDate);
    }
    // wirePayload shape (engine-FB-style):
    //   { id, payload_type: 'SwaptionVolSpec',
    //     payload: { swap_index_id, payload_type, payload: { base, ... } } }
    // Flatten the inner ``payload.payload`` (base + shape-specific
    // arrays) up to the orchestrator-side ``payload`` level so the
    // translator finds ``base`` at the depth it reads.
    const outer = wirePayload?.payload || {};
    const inner = outer.payload || {};
    const flat: Record<string, any> = { ...inner };
    if (outer.swap_index_id) flat.swap_index_id = outer.swap_index_id;
    return {
      name: wirePayload.id || volId || 'inline_vol',
      kind: wirePayload.payload_type,  // 'SwaptionVolSpec'
      payload: flat,
    };
  };

  // Build the top-level inline ``swaption_model`` (SwaptionModelRef).
  // ``kind`` is the IrModelType member name (``HullWhiteLattice`` /
  // ``Black`` / ``ShiftedBlack`` / ``Bachelier``), which the backend
  // maps onto the engine's model enum (HullWhiteLattice default). The
  // HW knobs live in payload; other kinds carry an empty payload
  // (they're pure model selectors).
  //
  // Model note: today the production swaption path is HullWhiteLattice/
  // Explicit, which prices off hw_sigma and IGNORES the BlackVol
  // surface forwarded above. The portal still forwards the surface
  // faithfully (orchestrator accepts it; engine just doesn't consume
  // it for HW). Wiring the surface to actually drive HW pricing is
  // deferred.
  const toThinAModel = (): { name: string; kind: string; payload: Record<string, any> } => {
    const payload: Record<string, any> = {};
    if (modelType === 'HullWhiteLattice') {
      payload.param_mode = modelParamMode;
      payload.hw_a = hwA;
      payload.hw_sigma = hwSigma;
      payload.lattice_steps = latticeSteps;
    }
    return {
      name: modelId,
      kind: modelType,
      payload,
    };
  };

  // Inline POST body for ``POST /v1/price/swaption``. Flat trade
  // body the backend reads (notional / strike / swap_type /
  // exercise_date / effective_date / termination_date) + role-tagged
  // top-level curves + top-level vol_surface + top-level
  // swaption_model. The SwaptionPriceRequest validator requires all
  // three when ``swaption`` is set inline.
  const buildThinARequest = async (
    curves: any[],
    resolvedIndices: IndexDef[],
  ): Promise<Record<string, any>> => {
    const surfaceBase = selectedVolSurfaceId ? volSurfaces.find(s => s.id === selectedVolSurfaceId) : undefined;
    const surfaceSnapshot = surfaceBase
      ? resolveVolSurfaceSnapshot(surfaceBase, asOfDate, getVolSurfaceResolutionMode())
      : null;
    const surface = surfaceBase && surfaceSnapshot
      ? {
          ...surfaceBase,
          base: { ...surfaceBase.base, ...surfaceSnapshot.base },
          expiries: surfaceSnapshot.expiries || surfaceBase.expiries,
          tenors: surfaceSnapshot.tenors || surfaceBase.tenors,
          grid: surfaceSnapshot.grid || surfaceBase.grid,
        }
      : surfaceBase;
    const resolveSurfaceGridFromQuotes = legacyQuoteBookGridGuard;
    const surfaceGrid = resolveSurfaceGridFromQuotes(surface);
    const surfaceWithGrid = surface ? { ...surface, grid: surfaceGrid || surface.grid } : surface;
    const pricingAsOfDate = surfaceWithGrid?.base?.reference_date || asOfDate;
    const surfaceShape = (surfaceWithGrid?.base?.shape || 'Constant');
    const surfaceForWire = surfaceWithGrid && surfaceShape === 'Constant' && !useSurfaceGrid
      ? { ...surfaceWithGrid, base: { ...surfaceWithGrid.base, constant_vol: volatility } }
      : surfaceWithGrid;
    const swapIndexId = deriveSwapIndexId(indexRef.id, resolvedIndices, underlyingType, surface);
    let volSurfaceRef: { name: string; kind: string; payload: Record<string, any> };
    try {
      volSurfaceRef = toThinAVolSurface(surfaceForWire, swapIndexId, pricingAsOfDate);
    } catch (err) {
      if (err instanceof VolSurfacePayloadError) throw err;
      throw new Error(err instanceof Error ? err.message : 'Failed to build swaption vol payload');
    }

    const bermudanDates = parseBermudanExerciseDates(bermudanExerciseDatesRaw);
    const trade: Record<string, any> = {
      notional: fixedLeg.notional,
      strike: fixedLeg.rate,
      swap_type: swapType,
      effective_date: fixedLeg.schedule.effectiveDate,
      termination_date: fixedLeg.schedule.terminationDate,
      exercise_type: exerciseType,
      settlement_type: settlementType,
      settlement_method: settlementMethod,
      ...(exerciseType === 'Bermudan'
        ? { exercise_dates: bermudanDates, exercise_date: bermudanDates[0] || exerciseDate }
        : { exercise_date: exerciseDate }),
    };

    // Curves: role-tag the first as discount, the second as forwarding.
    // In single-curve mode we only send one entry (the backend's
    // forwarding-curve refs default to discount when the role isn't
    // tagged — it falls back to ``curves[0]``).
    const thinACurves = curves.length > 1
      ? curves.map((c, i) => toThinACurve(_curveToTyped(c), i === 0 ? 'discount' : 'forwarding'))
      : [toThinACurve(_curveToTyped(curves[0]), 'discount')];

    const floatIndexDef = resolvedIndices.find(d => d.id === indexRef.id);
    return {
      swaption: trade,
      curves: thinACurves,
      vol_surface: volSurfaceRef,
      swaption_model: toThinAModel(),
      // The underlying float index (its tenor drives the float-leg frequency);
      // without it the backend falls back to EUR Euribor-6M.
      ...(floatIndexDef ? { index: toInlineIndexRef(floatIndexDef) } : {}),
      as_of: asOfDate,
    };
  };

  // The legacy ``curves`` array in handlePrice/handleSave is a thin
  // anonymous shape; this casts it to a Curve so toThinACurve can read
  // currency / name / reference_date defensively. (The fields not
  // present on the legacy array fall through ``undefined`` and the
  // helper substitutes role / asOfDate.)
  const _curveToTyped = (c: any): Curve => c as Curve;

  const currentCurves = () => {
    if (!discountCurve) throw new ProductInputError('Choose a discount curve.');
    const curves = [{
      id: 'discount',
      day_counter: discountCurve.day_counter,
      interpolator: discountCurve.interpolator,
      bootstrap_trait: discountCurve.bootstrap_trait,
      reference_date: discountCurve.reference_date || asOfDate,
      points: discountCurve.points,
    }];
    if (!useSameCurve) {
      if (!forecastCurve) throw new ProductInputError('Choose a forecast curve, or tick single curve.');
      if (forecastCurve.id !== discountCurve.id) {
        curves.push({
          id: 'forward',
          day_counter: forecastCurve.day_counter,
          interpolator: forecastCurve.interpolator,
          bootstrap_trait: forecastCurve.bootstrap_trait,
          reference_date: forecastCurve.reference_date || asOfDate,
          points: forecastCurve.points,
        });
      }
    }
    return curves;
  };

  const validateInputs = (): string | null => {
    if (!(fixedLeg.notional > 0)) return 'Notional must be greater than 0.';
    if (!exerciseDate) return 'Enter the exercise date.';
    if (fixedLeg.schedule.terminationDate <= fixedLeg.schedule.effectiveDate) return 'The underlying swap must end after it starts.';
    if (exerciseType === 'Bermudan') {
      if (parseBermudanExerciseDates(bermudanExerciseDatesRaw).length < 2) return 'A Bermudan swaption needs at least two exercise dates.';
      if (bermudanModelSource === 'saved' && !selectedSavedModelId) return 'Choose a calibrated model, or enter the model parameters.';
    }
    return null;
  };

  // What Save writes: the form record, and the priced request with the
  // curves, the saved surface and the saved model referenced by id (an
  // inline surface or model stays inside the priced request).
  const build = async (): Promise<ProductSavePayload<SwaptionRequest>> => {
    const problem = validateInputs();
    if (problem) throw new ProductInputError(problem);
    const curves = currentCurves();
    const curveIndexIds = collectIndexIdsFromCurves(curves);
    const allIndexIds = Array.from(new Set([indexRef.id, ...curveIndexIds]));
    const resolvedIndices = await resolveIndexDefs(allIndexIds);
    const unresolvedIds = missingIndexIds(allIndexIds, resolvedIndices);
    if (unresolvedIds.length > 0) {
      throw new ProductInputError(`these indices are not saved: ${unresolvedIds.join(', ')}. Add them in Market Data → Indices.`);
    }
    const request = await buildRequest(curves, resolvedIndices);
    let thin: Record<string, any>;
    try {
      thin = await buildThinARequest(curves, resolvedIndices);
    } catch (err) {
      throw new ProductInputError(err instanceof Error ? err.message : String(err));
    }
    const pricedCurves = [discountCurve as Curve, ...(curves.length > 1 ? [forecastCurve as Curve] : [])].map((c, i) =>
      curveRefOrInline(c, () => thin.curves[i]),
    );
    const surfaceRow = selectedVolSurfaceId && useSurfaceGrid ? await rowIdOf('vol_surface', selectedVolSurfaceId) : null;
    const modelRow = exerciseType === 'Bermudan' && bermudanModelSource === 'saved' && selectedSavedModelId
      ? await rowIdOf('swaption_model', selectedSavedModelId)
      : null;
    return {
      form: request,
      priced: {
        ...(thin.swaption as Record<string, unknown>),
        pricing: {
          curves: pricedCurves,
          ...(surfaceRow ? { vol_surface_id: surfaceRow } : { vol_surfaces: [thin.vol_surface] }),
          ...(modelRow ? { swaption_model_id: modelRow } : { models: [thin.swaption_model] }),
          ...(thin.index ? { index: thin.index } : {}),
        },
      },
      sourceRefs: buildSourceRefs({
        curveSetId,
        curves: [
          { role: 'discount', curveId: discountCurveId },
          ...(useSameCurve ? [] : [{ role: 'forward', curveId: forecastCurveId }]),
        ],
        volSurfaceId: selectedVolSurfaceId || undefined,
        swaptionModelId: modelRow ? selectedSavedModelId : undefined,
      }),
    };
  };

  const editor = useProductEditor<SwaptionRequest>({
    store: swaptionStore,
    routeId: id,
    basePath: '/products/swaption',
    pricedIdKey: 'swaptionId',
    deriveName: deriveSwaptionName,
    hydrate,
    build,
  });

  // A new swaption starts on a saved index in the discount curve's currency
  // (an index that is not saved cannot be priced).
  useEffect(() => {
    if (!editor.freshNew) return;
    void indexStore.getAll().then(all => {
      if (all.some(i => i.id === indexRef.id)) return;
      const pick = defaultRateIndex(all.filter(i => i.type === 'IBOR'), discountCurve?.currency)
        ?? defaultRateIndex(all, discountCurve?.currency);
      if (pick) setIndexRef({ id: pick.id });
    });
  }, [editor.freshNew, indexRef.id, discountCurve?.currency]);

  const handlePrice = async () => {
    if (exerciseModelProblem) {
      run.fail(exerciseModelProblem);
      return;
    }
    if (exerciseType === 'Bermudan') {
      const bermudanDates = parseBermudanExerciseDates(bermudanExerciseDatesRaw);
      if (bermudanDates.length < 2) {
        run.fail('Bermudan swaption requires at least two exercise dates.');
        return;
      }
      if (bermudanModelSource === 'saved' && !selectedSavedModelId) {
        run.fail('Select a calibrated model from Models or choose inline parameters.');
        return;
      }
    }
    // SABR-params surfaces require both discount and forwarding curves to
    // resolve a per-node ATM forward F(expiry, tenor) via
    // finalizeSwaptionVolEntryForPricing (engine).
    // Surface a clear, SABR-specific message before the request leaves the
    // browser instead of letting an opaque backend error bubble up.
    if (selectedSurfaceShape === 'SabrParams') {
      if (!discountCurve) {
        run.fail('SABR pricing requires a Discounting Curve.');
        return;
      }
      if (!useSameCurve && !forecastCurve) {
        run.fail('SABR pricing requires a Forwarding Curve (or enable single-curve mode).');
        return;
      }
    }
    if (!discountCurve) {
      run.fail('Please select a discount curve');
      return;
    }
    const problem = validateInputs() ?? (!discountCurve ? 'Choose a discount curve.' : (!useSameCurve && !forecastCurve ? 'Choose a forecast curve, or tick single curve.' : null));
    if (problem) {
      run.fail(problem);
      return;
    }

    run.start();

    try {
      // Price-arm selection. A saved swaption (appGraph
      // present) prices by-reference: a minimal {swaption_id, as_of}
      // body, and the orchestrator loads the trade + curve_set + vol_surface +
      // swaption_model server-side — so we skip the local curve/vol build
      // entirely. An unsaved swaption prices inline, unchanged.
      let request: unknown;
      if (editor.byReference && editor.pricedId) {
        const byRef: Record<string, unknown> = { swaption_id: editor.pricedId, as_of: asOfDate };
        // The float index rides by reference too (the stored trade does not
        // carry it; without it the backend falls back to EUR Euribor-6M).
        const [floatIndexDef] = indexRef.id ? await resolveIndexDefs([indexRef.id]) : [];
        request = floatIndexDef ? { ...byRef, index: toInlineIndexRef(floatIndexDef) } : byRef;
      } else {
        const curves = [{
          id: 'discount',
          day_counter: discountCurve.day_counter,
          interpolator: discountCurve.interpolator,
          bootstrap_trait: discountCurve.bootstrap_trait,
          reference_date: discountCurve.reference_date || asOfDate,
          points: discountCurve.points,
        }];
        if (!useSameCurve && forecastCurve && forecastCurve.id !== discountCurve.id) {
          curves.push({
            id: 'forward',
            day_counter: forecastCurve.day_counter,
            interpolator: forecastCurve.interpolator,
            bootstrap_trait: forecastCurve.bootstrap_trait,
            reference_date: forecastCurve.reference_date || asOfDate,
            points: forecastCurve.points,
          });
        }

        const curveIndexIds = collectIndexIdsFromCurves(curves);
        const allIndexIds = Array.from(new Set([indexRef.id, ...curveIndexIds]));
        const resolvedIndices = await resolveIndexDefs(allIndexIds);
        const unresolvedIds = missingIndexIds(allIndexIds, resolvedIndices);
        if (unresolvedIds.length > 0) {
          run.fail(`Selected curve references unknown indices: ${unresolvedIds.join(', ')}. Add them in Market Data → Indices.`);
          return;
        }

        // Inline arm: post the flat-trade-body + top-level curves +
        // top-level vol_surface + top-level swaption_model envelope.
        // ``preferBackendQuotes`` is no longer relevant — the portal
        // forwards quote_ids unresolved and the orchestrator
        // substitutes via its market-data client. The legacy ``buildRequest``
        // (handleSave) still constructs the fat shape for localStorage
        // round-trips, so saved swaptions keep loading without churn.
        const thinARequest = await buildThinARequest(curves, resolvedIndices);
        request = thinARequest;
      }

      const body = snap.withSnapshot(request);
      const response = await priceSwaption(body, asOfDate);
      const ok = response.success && response.data?.swaptions?.[0];
      run.finish({
        request: body,
        durationMs: response.duration_ms,
        requestId: response.requestId,
        result: ok ? (response.data!.swaptions![0] as SwaptionResultData) : null,
        error: ok ? null : response.error || 'Pricing failed',
        errorInfo: ok ? undefined : response.errorInfo,
      });
    } catch (err) {
      run.fail(err instanceof Error ? err.message : 'Pricing failed');
    }
  };

  const formatNumber = (n: number | undefined, decimals = 4) => {
    if (n === undefined || n === null) return '—';
    return n.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  };

  // Saved surfaces dated on or before the As-Of first, the others greyed with the reason.
  const volChoices = partitionByDate(volSurfaces, v => v.base?.reference_date, asOfDate, 'the As-Of');

  // Pre-flight date check: inputs dated after the As-Of hold the price click
  // (with "Set As-Of to <date>" / "Price anyway"); old inline curves get a note.
  const preflight = usePricingPreflight({
    asOf: asOfDate,
    entities: [
      curveSetEntity(getSavedCurveSets().find(cs => cs.id === curveSetId)),
      curveEntity(discountCurve),
      !useSameCurve ? curveEntity(forecastCurve) : null,
      volSurfaceEntity(selectedVolSurfaceId ? volSurfaces.find(s => s.id === selectedVolSurfaceId) : null),
    ],
    onSetAsOf: tradeAsOf.setAsOf,
    price: handlePrice,
  });

  const blockers = [
    ...(discountCurve ? [] : ['Choose a discount curve.']),
    ...(exerciseModelProblem ? [exerciseModelProblem] : []),
  ];
  const result = run.result;
  const isOis = underlyingType === 'OisSwap';
  const floatSchedule = isOis ? overnightLeg.schedule : floatingLeg.schedule;
  const setFloatSchedule = (patch: Partial<typeof floatingLeg.schedule>) => {
    if (isOis) setOvernightLeg(prev => ({ ...prev, schedule: { ...prev.schedule, ...patch } }));
    else setFloatingLeg(prev => ({ ...prev, schedule: { ...prev.schedule, ...patch } }));
  };
  const setFixedSchedule = (patch: Partial<typeof fixedLeg.schedule>) =>
    setFixedLeg(prev => ({ ...prev, schedule: { ...prev.schedule, ...patch } }));

  return (
    <ProductEditorShell
      editor={editor}
      singular={ui.singular}
      plural={ui.plural}
      subtitle="European or Bermudan swaption on a vanilla swap"
      basePath="/products/swaption"
      entityPath="/v1/swaptions"
      namePlaceholder="Swaption name…"
      productSlug="swaptions"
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
                  onChangeCurveSet={(csId) => setCurveSetId(csId)}
                  onChangeCurve={(id, curve) => {
                    setDiscountCurveId(id);
                    setDiscountCurve(curve);
                  }}
                />
              </Field>
              <Field
                label="Forecast curve"
                aside={
                  <label className="flex items-center gap-1.5 font-normal text-fg-secondary">
                    <input
                      type="checkbox"
                      checked={useSameCurve}
                      onChange={e => setUseSameCurve(e.target.checked)}
                      className="h-3 w-3 rounded border-line-strong"
                    />
                    Same as discount (single curve)
                  </label>
                }
              >
                {useSameCurve ? (
                  <input
                    type="text"
                    value={discountCurve?.name || 'Choose the discount curve first'}
                    disabled
                    className={inputClass}
                    aria-label="Forecast curve"
                  />
                ) : (
                  <CurveSetSelector
                    asOf={asOfDate}
                    label=""
                    curveRole="forward"
                    curveSetId={curveSetId}
                    curveId={forecastCurveId}
                    onChangeCurveSet={(csId) => setCurveSetId(csId)}
                    onChangeCurve={(id, curve) => {
                      setForecastCurveId(id);
                      setForecastCurve(curve);
                    }}
                  />
                )}
              </Field>
              <Field label="Vol surface" htmlFor="swaption-vol-source">
                <select
                  id="swaption-vol-source"
                  value={selectedVolSurfaceId}
                  onChange={e => setSelectedVolSurfaceId(e.target.value)}
                  className={inputClass}
                >
                  <option value="">Inline volatility (below)</option>
                  {volChoices.usable.map(surface => (
                    <option key={surface.id} value={surface.id}>{withDate(surface.id, surface.base?.reference_date)}</option>
                  ))}
                  {volChoices.unusable.map(({ item: surface, reason }) => (
                    <option key={surface.id} value={surface.id} className="text-fg-disabled">{withDate(surface.id, surface.base?.reference_date)} ({reason})</option>
                  ))}
                </select>
                {usingStoredSurface && selectedSurfaceShape === 'Constant' ? (
                  <label className="mt-2 flex items-center gap-2 text-xs text-fg-muted" htmlFor="useSurfaceGrid">
                    <input
                      type="checkbox"
                      id="useSurfaceGrid"
                      checked={useSurfaceGrid}
                      onChange={e => setUseSurfaceGrid(e.target.checked)}
                      className="rounded border-line-strong"
                    />
                    Use the surface's constant vol (untick to override with the inline vol)
                  </label>
                ) : null}
                {surfaceProvidesGrid ? (
                  <p className="mt-1 text-xs text-fg-muted">
                    The vol comes from the saved {selectedSurfaceShape} surface, read per expiry and tenor by the backend; edit it in Volatility → Vol workbench.
                  </p>
                ) : null}
              </Field>
              <Field label="Model" htmlFor="swaption-model-type">
                <OptionSelect id="swaption-model-type" value={modelType} options={MODEL_TYPES} onChange={v => setModelType(v as IrModelType)} disabled={exerciseType === 'Bermudan'} />
              </Field>
              {!surfaceProvidesGrid ? (
                <FullRow>
                  <div className="rounded-lg border border-line bg-surface p-4" data-testid="swaption-inline-vol">
                    <SubHeading>Inline volatility</SubHeading>
                    <FieldGrid>
                      <Field label="Volatility type" htmlFor="swaption-vol-type">
                        <OptionSelect id="swaption-vol-type" value={volType} options={VOL_TYPES} onChange={v => setVolType(v as VolatilityType)} />
                      </Field>
                      <Field label={`Constant vol (${volType === 'Normal' ? 'bp, normal' : '%'})`} htmlFor="swaption-vol">
                        <NumberField id="swaption-vol" unit={volType === 'Normal' ? 'bp' : '%'} value={volatility} onChange={v => setVolatility(v ?? 0)} />
                      </Field>
                      {volType === 'ShiftedLognormal' ? (
                        <Field label="Displacement" htmlFor="swaption-vol-shift">
                          <NumberField id="swaption-vol-shift" value={volDisplacement} onChange={v => setVolDisplacement(v ?? 0)} />
                        </Field>
                      ) : null}
                      <DayCountField id="swaption-vol-dc" value={volDayCounter} onChange={setVolDayCounter} />
                      <Field label="Calendar" htmlFor="swaption-vol-calendar">
                        <OptionSelect id="swaption-vol-calendar" value={volCalendar} options={CALENDARS} onChange={setVolCalendar} />
                      </Field>
                      <Field label="Date adjustment" htmlFor="swaption-vol-bdc">
                        <OptionSelect id="swaption-vol-bdc" value={volConvention} options={BUSINESS_DAY_CONVENTIONS} onChange={setVolConvention} />
                      </Field>
                    </FieldGrid>
                  </div>
                </FullRow>
              ) : null}
              <FullRow>
                <div className="rounded-lg border border-line bg-surface p-4" data-testid="swaption-model">
                  <SubHeading>Model parameters</SubHeading>
                  <FieldGrid>
                    <Field label="Model id" htmlFor="swaption-model-id">
                      <input id="swaption-model-id" type="text" value={modelId} onChange={e => setModelId(e.target.value)} className={inputClass} />
                    </Field>
                    {exerciseType === 'Bermudan' ? (
                      <Field label="Hull-White parameters" htmlFor="swaption-model-source">
                        <OptionSelect
                          id="swaption-model-source"
                          value={bermudanModelSource}
                          options={['inline', 'saved']}
                          labels={{ inline: 'Inline parameters', saved: 'Calibrated model from Models' }}
                          onChange={v => setBermudanModelSource(v as 'inline' | 'saved')}
                        />
                      </Field>
                    ) : null}
                    {exerciseType === 'Bermudan' && bermudanModelSource === 'saved' ? (
                      <Field label="Swaption model" htmlFor="swaption-saved-model" hint="Calibrate models in Volatility → Swaption models.">
                        <DatedSelect
                          id="swaption-saved-model"
                          value={selectedSavedModelId}
                          onChange={setSelectedSavedModelId}
                          placeholder="Select a model…"
                          options={swaptionModels.map(m => ({ id: m.id, label: `${m.id} (a=${m.hw_a.toFixed(4)}, sigma=${m.hw_sigma.toFixed(4)})` }))}
                        />
                      </Field>
                    ) : null}
                    {modelType === 'HullWhiteLattice' ? (
                      <>
                        <Field label="Parameter mode" htmlFor="swaption-param-mode">
                          <OptionSelect id="swaption-param-mode" value={modelParamMode} options={['Explicit', 'Calibrate']} onChange={v => setModelParamMode(v as ModelParamMode)} />
                        </Field>
                        <Field label="Mean reversion (HW a)" htmlFor="swaption-hw-a">
                          <NumberField id="swaption-hw-a" value={hwA} onChange={v => setHwA(v ?? 0)} disabled={exerciseType === 'Bermudan' && bermudanModelSource === 'saved'} />
                        </Field>
                        <Field label="Volatility (HW sigma)" htmlFor="swaption-hw-sigma">
                          <NumberField id="swaption-hw-sigma" value={hwSigma} onChange={v => setHwSigma(v ?? 0)} disabled={exerciseType === 'Bermudan' && bermudanModelSource === 'saved'} />
                        </Field>
                        <Field label="Lattice steps" htmlFor="swaption-lattice-steps">
                          <NumberField id="swaption-lattice-steps" integer value={latticeSteps} onChange={v => setLatticeSteps(v ?? 0)} />
                        </Field>
                      </>
                    ) : null}
                  </FieldGrid>
                </div>
              </FullRow>
            </PricingContextCard>

            <TradeSection title="Option terms">
              <FieldGrid>
                <Field label="Exercise type" htmlFor="swaption-exercise-type">
                  <OptionSelect id="swaption-exercise-type" value={exerciseType} options={EXERCISE_TYPES} onChange={v => setExerciseType(v as ExerciseType)} />
                </Field>
                <Field label="Exercise date" htmlFor="swaption-exercise-date">
                  <input id="swaption-exercise-date" type="date" value={exerciseDate} onChange={e => setExerciseDate(e.target.value)} className={inputClass} />
                </Field>
                <Field label="Settlement type" htmlFor="swaption-settlement-type">
                  <OptionSelect
                    id="swaption-settlement-type"
                    value={settlementType}
                    options={SETTLEMENT_TYPES}
                    onChange={v => {
                      const next = v as SettlementType;
                      setSettlementType(next);
                      // Keep the method consistent with the type (QuantLib rule).
                      if (!SETTLEMENT_METHODS[next].includes(settlementMethod)) setSettlementMethod(SETTLEMENT_METHODS[next][0]);
                    }}
                  />
                </Field>
                <Field label="Settlement method" htmlFor="swaption-settlement-method">
                  <OptionSelect id="swaption-settlement-method" value={settlementMethod} options={SETTLEMENT_METHODS[settlementType]} onChange={v => setSettlementMethod(v as SettlementMethod)} />
                </Field>
                {exerciseType === 'Bermudan' ? (
                  <FullRow>
                    <Field label="Exercise dates (one per line)" htmlFor="swaption-bermudan-dates" hint="A Bermudan needs at least two valid dates (YYYY-MM-DD).">
                      <textarea
                        id="swaption-bermudan-dates"
                        value={bermudanExerciseDatesRaw}
                        onChange={e => setBermudanExerciseDatesRaw(e.target.value)}
                        placeholder="2027-02-09&#10;2028-02-09&#10;2029-02-09"
                        className={`${inputClass} min-h-[92px] font-mono text-xs`}
                      />
                    </Field>
                  </FullRow>
                ) : null}
              </FieldGrid>
              {exerciseModelProblem ? (
                <p className="text-xs text-error" data-testid="exercise-model-error">{exerciseModelProblem}</p>
              ) : null}
            </TradeSection>

            <TradeSection title="Underlying swap">
              <FieldGrid>
                <Field label="Direction" htmlFor="swaption-side">
                  <OptionSelect
                    id="swaption-side"
                    value={swapType}
                    options={['Payer', 'Receiver']}
                    labels={{ Payer: 'Payer (pay fixed, receive floating)', Receiver: 'Receiver (receive fixed, pay floating)' }}
                    onChange={v => setSwapType(v as SwapType)}
                  />
                </Field>
                <Field label="Underlying type" htmlFor="swaption-underlying-type">
                  <OptionSelect
                    id="swaption-underlying-type"
                    value={underlyingType}
                    options={['IborSwap', 'OisSwap']}
                    labels={{ IborSwap: 'IBOR swap', OisSwap: 'OIS swap' }}
                    onChange={v => setUnderlyingType(v as UnderlyingType)}
                  />
                </Field>
                <NotionalField
                  id="swaption-notional"
                  currency={discountCurve?.currency}
                  value={fixedLeg.notional}
                  onChange={v => {
                    const notional = v ?? 0;
                    setFixedLeg(prev => ({ ...prev, notional }));
                    setFloatingLeg(prev => ({ ...prev, notional }));
                    setOvernightLeg(prev => ({ ...prev, notional }));
                  }}
                />
                <Field label="Strike (%)" htmlFor="swaption-strike">
                  <NumberField id="swaption-strike" unit="%" value={fixedLeg.rate} onChange={v => setFixedLeg(prev => ({ ...prev, rate: v ?? 0 }))} />
                </Field>
                <div>
                  <IndexPicker
                    label={isOis ? 'Overnight index' : 'Floating index'}
                    value={indexRef}
                    onChange={(ref: IndexRef) => setIndexRef(ref)}
                    filter={isOis ? 'Overnight' : 'Ibor'}
                  />
                </div>
                {!isOis ? (
                  <>
                    <Field label="Floating spread (bp)" htmlFor="swaption-float-spread">
                      <NumberField id="swaption-float-spread" unit="bp" value={floatingLeg.spread} onChange={v => setFloatingLeg(prev => ({ ...prev, spread: v ?? 0 }))} />
                    </Field>
                    <Field label="Fixing days" htmlFor="swaption-fixing-days">
                      <NumberField id="swaption-fixing-days" integer value={floatingLeg.fixingDays} onChange={v => setFloatingLeg(prev => ({ ...prev, fixingDays: v ?? 0 }))} />
                    </Field>
                  </>
                ) : (
                  <>
                    <Field label="Overnight spread (bp)" htmlFor="swaption-on-spread">
                      <NumberField id="swaption-on-spread" unit="bp" value={overnightLeg.spread} onChange={v => setOvernightLeg(prev => ({ ...prev, spread: v ?? 0 }))} />
                    </Field>
                    <Field label="Averaging" htmlFor="swaption-on-averaging">
                      <OptionSelect id="swaption-on-averaging" value={overnightLeg.averagingMethod} options={['Compound', 'Simple', 'SimpleThenCompounded']} onChange={v => setOvernightLeg(prev => ({ ...prev, averagingMethod: v }))} />
                    </Field>
                    <Field label="Lookback (d)" htmlFor="swaption-on-lookback">
                      <NumberField id="swaption-on-lookback" integer value={overnightLeg.lookbackDays} onChange={v => setOvernightLeg(prev => ({ ...prev, lookbackDays: v ?? 0 }))} />
                    </Field>
                    <Field label="Lockout (d)" htmlFor="swaption-on-lockout">
                      <NumberField id="swaption-on-lockout" integer value={overnightLeg.lockoutDays} onChange={v => setOvernightLeg(prev => ({ ...prev, lockoutDays: v ?? 0 }))} />
                    </Field>
                    <Field label="Observation">
                      <div className="flex min-h-[38px] flex-wrap items-center gap-x-4 gap-y-1">
                        <label className="flex items-center gap-2 text-sm text-fg-secondary">
                          <input type="checkbox" checked={overnightLeg.applyObservationShift} onChange={e => setOvernightLeg(prev => ({ ...prev, applyObservationShift: e.target.checked }))} className="rounded border-line-strong" />
                          Observation shift
                        </label>
                        <label className="flex items-center gap-2 text-sm text-fg-secondary">
                          <input type="checkbox" checked={overnightLeg.telescopicValueDates} onChange={e => setOvernightLeg(prev => ({ ...prev, telescopicValueDates: e.target.checked }))} className="rounded border-line-strong" />
                          Telescopic dates
                        </label>
                      </div>
                    </Field>
                  </>
                )}
              </FieldGrid>
            </TradeSection>

            <TradeSection title="Schedule">
              <SubHeading>Fixed leg</SubHeading>
              <FieldGrid cols={4}>
                <ScheduleFields
                  idPrefix="swaption-fixed"
                  frequencies={FREQUENCIES}
                  show={{ convention: false, terminationConvention: false, rule: false }}
                  value={{
                    start: fixedLeg.schedule.effectiveDate,
                    end: fixedLeg.schedule.terminationDate,
                    frequency: fixedLeg.schedule.frequency,
                    calendar: fixedLeg.schedule.calendar,
                  }}
                  onChange={patch => {
                    if (patch.start !== undefined) setFixedSchedule({ effectiveDate: patch.start });
                    if (patch.end !== undefined) setFixedSchedule({ terminationDate: patch.end });
                    if (patch.frequency !== undefined) setFixedSchedule({ frequency: patch.frequency });
                    if (patch.calendar !== undefined) {
                      // One calendar for both legs.
                      setFixedSchedule({ calendar: patch.calendar });
                      setFloatSchedule({ calendar: patch.calendar });
                    }
                  }}
                />
                <DayCountField id="swaption-fixed-dc" value={fixedLeg.dayCounter} onChange={v => setFixedLeg(prev => ({ ...prev, dayCounter: v }))} />
                <PaymentFields idPrefix="swaption-fixed" convention={fixedLeg.paymentConvention} onConvention={v => setFixedLeg(prev => ({ ...prev, paymentConvention: v }))} />
              </FieldGrid>
              <SubHeading>{isOis ? 'Overnight leg' : 'Floating leg'}</SubHeading>
              <FieldGrid cols={4}>
                <ScheduleFields
                  idPrefix="swaption-float"
                  frequencies={FREQUENCIES}
                  show={{ calendar: false, convention: false, terminationConvention: false, rule: false }}
                  value={{
                    start: floatSchedule.effectiveDate,
                    end: floatSchedule.terminationDate,
                    frequency: floatSchedule.frequency,
                  }}
                  onChange={patch => {
                    if (patch.start !== undefined) setFloatSchedule({ effectiveDate: patch.start });
                    if (patch.end !== undefined) setFloatSchedule({ terminationDate: patch.end });
                    if (patch.frequency !== undefined) setFloatSchedule({ frequency: patch.frequency });
                  }}
                />
                {isOis ? (
                  <PaymentFields
                    idPrefix="swaption-on"
                    lag={overnightLeg.paymentLag}
                    onLag={v => setOvernightLeg(prev => ({ ...prev, paymentLag: v }))}
                    calendar={overnightLeg.paymentCalendar}
                    onCalendar={v => setOvernightLeg(prev => ({ ...prev, paymentCalendar: v }))}
                  />
                ) : null}
              </FieldGrid>
            </TradeSection>

            <PriceBar
              onPrice={preflight.requestPrice}
              loading={run.loading}
              blockers={blockers}
              heldReason={preflight.heldReason}
              unsavedEdits={editor.edited && Boolean(editor.pricedId)}
              durationMs={run.durationMs}
              requestId={run.requestId}
              pricedAt={run.pricedAt}
              lastRequest={run.request}
              requestFileName={`swaption-request-${asOfDate}`}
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
            emptyHint="Set the swaption inputs and click Price."
            npv={formatAmount(result?.npv, discountCurve?.currency)}
            npvNote={`Premium of the option held long: the right to enter the swap as ${swapType === 'Payer' ? 'payer (pay fixed)' : 'receiver (receive fixed)'}.`}
            metrics={[
              {
                label: `Implied volatility (${volType === 'Normal' ? 'normal, bp' : 'lognormal, %'})`,
                value: volType === 'Normal' ? formatBp(result?.implied_volatility) : formatPercent(result?.implied_volatility),
              },
              { label: 'ATM forward rate', value: formatPercent(result?.atm_forward) },
              { label: 'Annuity', value: formatNumber(result?.annuity, 6) },
              { label: 'Delta', value: formatNumber(result?.delta, 6) },
              { label: 'Vega', value: formatNumber(result?.vega, 6) },
              { label: 'DV01', value: formatNumber(result?.dv01, 6) },
              { label: 'Gamma', value: formatNumber(result?.gamma, 6) },
              { label: 'Theta', value: formatNumber(result?.theta, 6) },
            ]}
          />
        }
      />
    </ProductEditorShell>
  );
}
