import { missingIndexIds } from '../../lib/builtinIndices';
import { isTradeOwned } from '../../lib/types';
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import CurveSetSelector from '../../components/products/CurveSetSelector';
import { usePricingPreflight } from '../../components/products/PricingDateCheck';
import { curveEntity, curveSetEntity } from '../../lib/dateCoherence';
import { getSavedCurveSets } from '../../lib/storage/curveSets';
import { AnyCurvePoint, collectIndexRefIds, Curve, DATE_GENERATION_RULES, IndexDef, TIME_UNITS, TimeUnit } from '../../lib/types';
import { priceCds } from '../../lib/api/cdsPricingService';
import type { components } from '../../lib/api/_generated/orchestrator';
import ProductResult from '../../components/products/ProductResult';
import { curveBodyForApi, normalizeCdsQuoteForApi, normalizeCurveForApi, normalizeIndexDefForApi } from '../../lib/api-normalizers';
import { CdsRequest, cdsStore, deriveCdsName } from '../../lib/storage/cds';
import { buildSourceRefs } from '../../lib/storage/sourceRefs';
import type { StoredEntry } from '../../lib/storage/wrappedStore';
import { ownedPlaceholder, type OwnedEntitySpec } from '../../lib/storage/wrappedStoreTrades';
import { getCreditCurveById, getCreditCurves, resolveCreditCurve } from '../../lib/storage/creditCurves';
import { indexStore, storedToRateIndexDef } from '../../lib/storage/indices';
import NumberField from '../../components/ui/NumberField';
import { formatAmount, formatBp, formatPercent } from '../../components/products/productFormat';
import ProductEditorShell from '../../components/products/ProductEditorShell';
import { ProductInputError, useProductEditor, type ProductSavePayload } from '../../components/products/useProductEditor';
import { curveRefOrInline, isUuid, marketSelectionOf, pricedString, savedCurve } from '../../components/products/marketRefs';
import { businessIdOf, rowIdOf } from '../../components/products/entityIds';
import { addYears, spotDate } from '../../components/products/tradeDefaults';
import { entityUi } from '../../components/ui/entityUi';
import Button from '../../components/ui/Button';
import {
  CheckField,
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
  ReadOnlyValue,
  ScheduleFields,
  SubHeading,
  TradeLayout,
  TradeSection,
  usePriceRun,
  useTradeAsOf,
  type DatedOption,
} from '../../components/products/frame';

type ProtectionSide = 'Buyer' | 'Seller';
type CreditCurveMode = 'flat' | 'quotes';
type CreditCurveSourceMode = 'saved' | 'inline';
type CdsQuoteType = 'ParSpread' | 'Upfront';

interface CreditSpreadPoint {
  tenor_number: number;
  tenor_time_unit: TimeUnit;
  spread: number;
}

interface ApiCdsQuote {
  tenor_number: number;
  tenor_time_unit: TimeUnit;
  quote_type: CdsQuoteType;
  quote_id?: string;
  quoted_par_spread?: number;
  quoted_upfront?: number;
  running_coupon?: number;
}

interface CdsResultData {
  npv?: number;
  fair_spread?: number;
  fair_upfront?: number;
  default_leg_npv?: number;
  premium_leg_npv?: number;
  error?: { error_message?: string };
}

const defaultSpreadPoints: CreditSpreadPoint[] = [
  { tenor_number: 1, tenor_time_unit: 'Years', spread: 0.0080 },
  { tenor_number: 3, tenor_time_unit: 'Years', spread: 0.0100 },
  { tenor_number: 5, tenor_time_unit: 'Years', spread: 0.0120 },
];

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

export default function Cds() {
  const { id } = useParams();
  const ui = entityUi.cds;
  const tradeAsOf = useTradeAsOf();
  // A chosen market snapshot fixes the As-Of to its date.
  const snap = tradeAsOf.snap;
  const asOfDate = tradeAsOf.asOf;
  const defaultStart = spotDate(asOfDate, 1);
  const [curveSetId, setCurveSetId] = useState('');
  const [discountCurveId, setDiscountCurveId] = useState('');
  const [discountCurve, setDiscountCurve] = useState<Curve | null>(null);

  const [side, setSide] = useState<ProtectionSide>('Buyer');
  const [notional, setNotional] = useState(10_000_000);
  const [spread, setSpread] = useState(0.0100);
  const [upfront, setUpfront] = useState(0);
  const [dayCounter, setDayCounter] = useState('Actual360');
  const [businessDayConvention, setBusinessDayConvention] = useState('Following');

  const [effectiveDate, setEffectiveDate] = useState(defaultStart);
  const [terminationDate, setTerminationDate] = useState(addYears(defaultStart, 5));
  const [calendar, setCalendar] = useState('TARGET');
  const [frequency, setFrequency] = useState('Quarterly');
  const [convention, setConvention] = useState('Following');
  const [terminationConvention, setTerminationConvention] = useState('Unadjusted');
  const [dateGenerationRule, setDateGenerationRule] = useState('TwentiethIMM');
  const [endOfMonth, setEndOfMonth] = useState(false);

  const [creditCurveMode, setCreditCurveMode] = useState<CreditCurveMode>('quotes');
  const [creditCurveSourceMode, setCreditCurveSourceMode] = useState<CreditCurveSourceMode>('saved');
  const [selectedCreditCurveId, setSelectedCreditCurveId] = useState('');
  const [recoveryRate, setRecoveryRate] = useState(0.4);
  const [flatHazardRate, setFlatHazardRate] = useState(0.02);
  const [spreadPoints, setSpreadPoints] = useState<CreditSpreadPoint[]>(defaultSpreadPoints);
  const [creditCurveOptions, setCreditCurveOptions] = useState<DatedOption[]>([]);

  const run = usePriceRun<CdsResultData>();

  useEffect(() => {
    const ids = getCreditCurves().filter(c => !isTradeOwned(c)).map(c => c.id);
    setCreditCurveOptions(getCreditCurves().filter(c => !isTradeOwned(c)).map(c => ({ id: c.id, label: c.name && c.name !== c.id ? `${c.id} — ${c.name}` : c.id })));
    if (!selectedCreditCurveId && ids.length > 0) setSelectedCreditCurveId(ids[0]);
  }, []);

  const selectedCreditCurve = useMemo(
    () => (selectedCreditCurveId ? getCreditCurveById(selectedCreditCurveId) : null),
    [selectedCreditCurveId]
  );

  // Put a saved CDS into the form: trade terms from the record, the market
  // (discount curve, credit curve) from what the trade prices on.
  const hydrate = async (entry: StoredEntry<CdsRequest>, priced: Record<string, unknown> | null) => {
        const saved = entry.request;
        const sel = await marketSelectionOf(entry.sourceRefs, priced, ['discount']);
        const disc = savedCurve(sel.curves.discount);
        setCurveSetId(sel.curveSetId);
        setDiscountCurveId(disc?.id ?? '');
        setDiscountCurve(disc);
        // The credit curve: a saved one by id, else the trade's own inline curve.
        const pricedCreditRow = pricedString(priced, 'credit_curve_id', 'creditCurveId');
        const ownedCredit = (entry.appGraph as any)?.owned?.credit?.id as string | undefined;
        const savedCreditId = entry.sourceRefs?.creditCurveId
          ?? (pricedCreditRow && pricedCreditRow !== ownedCredit ? await businessIdOf('credit_curve', pricedCreditRow) : null);
        run.reset();
        const pricing = saved?.pricing || {};
        const cdsItem = saved?.cds_list?.[0] || {};
        const cds = cdsItem?.cds || {};
        const pricingCreditCurves = Array.isArray(pricing.credit_curves) ? pricing.credit_curves : [];
        const pricingCreditCurve = pricingCreditCurves.find((c: any) => c.id === cdsItem?.credit_curve_id) || pricingCreditCurves[0] || {};
        const creditCurve = cdsItem?.credit_curve || pricingCreditCurve || {};
        const schedule = cds?.schedule || {};
        const existingSavedCurveId = savedCreditId && getCreditCurveById(savedCreditId)
          ? savedCreditId
          : (cdsItem?.credit_curve_id && getCreditCurveById(cdsItem.credit_curve_id) ? cdsItem.credit_curve_id : '');
        if (existingSavedCurveId) {
          setCreditCurveSourceMode('saved');
          setSelectedCreditCurveId(existingSavedCurveId);
        } else {
          setCreditCurveSourceMode('inline');
        }
        if (cds.side) setSide(cds.side);
        if (cds.notional !== undefined) setNotional(cds.notional);
        if (cds.running_coupon !== undefined) setSpread(cds.running_coupon);
        else if (cds.spread !== undefined) setSpread(cds.spread);
        if (cds.upfront !== undefined) setUpfront(cds.upfront);
        if (cds.day_counter) setDayCounter(cds.day_counter);
        if (cds.business_day_convention) setBusinessDayConvention(cds.business_day_convention);

        if (schedule.effective_date) setEffectiveDate(schedule.effective_date);
        if (schedule.termination_date) setTerminationDate(schedule.termination_date);
        if (schedule.calendar) setCalendar(schedule.calendar);
        if (schedule.frequency) setFrequency(schedule.frequency);
        if (schedule.convention) setConvention(schedule.convention);
        if (schedule.termination_date_convention) setTerminationConvention(schedule.termination_date_convention);
        if (schedule.date_generation_rule) setDateGenerationRule(schedule.date_generation_rule);
        if (schedule.end_of_month !== undefined) setEndOfMonth(!!schedule.end_of_month);

        if (creditCurve.recovery_rate !== undefined) setRecoveryRate(creditCurve.recovery_rate);
        if (creditCurve.flat_hazard_rate !== undefined) {
          setCreditCurveMode('flat');
          setFlatHazardRate(creditCurve.flat_hazard_rate);
        } else if (Array.isArray(creditCurve.quotes) && creditCurve.quotes.length > 0) {
          setCreditCurveMode('quotes');
          setSpreadPoints(creditCurve.quotes.map((q: any) => ({
            tenor_number: q.tenor_number,
            tenor_time_unit: q.tenor_time_unit,
            spread: q.quoted_par_spread ?? q.spread ?? 0,
          })));
        }
  };

  const updateSpreadPoint = (index: number, patch: Partial<CreditSpreadPoint>) => {
    setSpreadPoints(prev => prev.map((row, i) => i === index ? { ...row, ...patch } : row));
  };

  const addSpreadPoint = () => {
    setSpreadPoints(prev => [...prev, { tenor_number: 7, tenor_time_unit: 'Years', spread: 0.013 }]);
    markEdited();
  };

  const removeSpreadPoint = (index: number) => {
    setSpreadPoints(prev => prev.filter((_, i) => i !== index));
    markEdited();
  };

  // Inline POST body for ``POST /v1/price/cds``.
  // Flat trade body + role-tagged top-level discount curve (CurveRef,
  // which forbids extra fields) + top-level ``credit_curve``
  // (CreditCurveRef) the backend validator requires. Curve points carry
  // ``quote_id`` unresolved (the backend substitutes). Credit-curve
  // points carry inline ``quoted_par_spread`` / ``quoted_upfront`` only
  // (credit curves bypass market data). ``upfront_date`` is OMITTED unless an
  // explicit ``upfront`` value is provided (the backend emits upfront_date
  // only when a real upfront exists; emitting it unconditionally pulls the
  // engine's upfront-CDS path, a known trap).
  const toThinACurve = (curve: any, role: 'discount' = 'discount'): any => {
    const normalized = normalizeCurveForApi(curve);
    const out: Record<string, any> = {
      name: curve.id || curve.name || role,
      points: normalized.points,
    };
    if (curve.currency) out.currency = curve.currency;
    if (curve.day_counter) out.day_counter = curve.day_counter;
    if (curve.reference_date) out.reference_date = curve.reference_date;
    out.body = curveBodyForApi(curve, role);
    return out;
  };

  // Build the top-level ``credit_curve`` (CreditCurveRef, inline).
  // Credit curves bypass market data, so points carry literal values and
  // never a ``quote_id``. ``resolveCreditCurve`` (creditCurves.ts) returns numeric
  // ``quoted_par_spread`` for saved curves; we strip any
  // ``quote_id`` here belt-and-braces.
  const toThinACreditCurve = (): { ref?: { credit_curve_id: string }; inline?: Record<string, any> } | null => {
    const cleanedSpreadPoints = spreadPoints
      .filter(p => p.tenor_number > 0)
      .map(p => ({ ...p, spread: Number(p.spread) }));
    const inlineResolved = creditCurveMode === 'flat'
      ? { recovery_rate: recoveryRate, flat_hazard_rate: flatHazardRate }
      : {
          recovery_rate: recoveryRate,
          quotes: cleanedSpreadPoints.map(p => ({
            tenor_number: p.tenor_number,
            tenor_time_unit: p.tenor_time_unit,
            quote_type: 'ParSpread' as const,
            quoted_par_spread: p.spread,
          })),
        };
    const savedResolved = selectedCreditCurve ? resolveCreditCurve(selectedCreditCurve, asOfDate) : null;
    const resolved: any = creditCurveSourceMode === 'saved' ? savedResolved : inlineResolved;
    if (!resolved) return null;
    const hasFlat = typeof resolved.flat_hazard_rate === 'number';
    const hasQuotes = Array.isArray(resolved.quotes) && resolved.quotes.length > 0;
    if (!hasFlat && !hasQuotes) return null;

    const name = (creditCurveSourceMode === 'saved' && selectedCreditCurve
      ? (selectedCreditCurve.name || selectedCreditCurve.id)
      : 'inline_credit_curve') || 'credit_curve';

    const body: Record<string, any> = {};
    if (hasFlat) {
      body.flat_hazard_rate = resolved.flat_hazard_rate;
    } else {
      // Drop ``quote_id`` and normalize the tenor to ``{n, unit}``.
      body.points = (resolved.quotes as any[]).map((q: any) => {
        const stripped = { ...q };
        delete stripped.quote_id;
        return normalizeCdsQuoteForApi(stripped);
      });
    }
    return {
      inline: {
        name,
        source: creditCurveSourceMode === 'saved' && selectedCreditCurve?.source
          ? selectedCreditCurve.source
          : (hasFlat ? 'flat' : 'manual'),
        recovery_rate: resolved.recovery_rate,
        body,
      },
    };
  };

  const buildThinARequest = (curves: any[]): Record<string, any> | null => {
    if (!curves.length) return null;
    const cc = toThinACreditCurve();
    if (!cc) return null;

    const trade: Record<string, any> = {
      side,
      notional,
      running_coupon: spread,
      day_counter: dayCounter,
      business_day_convention: businessDayConvention,
      schedule: {
        calendar,
        effective_date: effectiveDate,
        termination_date: terminationDate,
        frequency,
        convention,
        termination_date_convention: terminationConvention,
        date_generation_rule: dateGenerationRule,
        end_of_month: endOfMonth,
      },
    };
    // Emit ``upfront`` (and only then is upfront_date
    // engineered by the backend) only when the user actually entered one.
    // Omitting upfront_date keeps the running-spread CDS off the engine's
    // fairUpfront() path.
    if (upfront !== 0) trade.upfront = upfront;

    return {
      cds: trade,
      curves: [toThinACurve(curves[0], 'discount')],
      credit_curve: cc.inline,
      as_of: asOfDate,
    };
  };

  // Legacy "fat" request shape — preserved for the save flow so persisted
  // CDS entries continue to round-trip through localStorage with the same
  // schema. Not posted on the wire anymore.
  const buildRequest = async (
    curves: any[],
    resolvedIndices: IndexDef[],
  ): Promise<CdsRequest | null> => {
    const cleanedSpreadPoints = spreadPoints
      .filter(p => p.tenor_number > 0)
      .map(p => ({ ...p, spread: Number(p.spread) }));

    const inlineCreditCurve = creditCurveMode === 'flat'
      ? {
          recovery_rate: recoveryRate,
          flat_hazard_rate: flatHazardRate,
        }
      : {
          recovery_rate: recoveryRate,
          quotes: cleanedSpreadPoints,
        };

    const savedCreditCurveResolved = selectedCreditCurve ? resolveCreditCurve(selectedCreditCurve, asOfDate) : null;
    const creditCurve = creditCurveSourceMode === 'saved'
      ? savedCreditCurveResolved
      : inlineCreditCurve;

    if (!creditCurve) return null;
    if (creditCurve.flat_hazard_rate === undefined && (!creditCurve.quotes || creditCurve.quotes.length === 0)) {
      return null;
    }

    // No browser quote snapshot rides on the saved body: quote ids are
    // resolved server-side at pricing time, credit curves carry spreads.

    const apiQuotes: ApiCdsQuote[] = (creditCurve.quotes || []).map((q: any) => ({
      tenor_number: q.tenor_number,
      tenor_time_unit: q.tenor_time_unit,
      quote_type: q.quote_type || 'ParSpread',
      ...(q.quote_id ? { quote_id: q.quote_id } : {}),
      ...(q.quoted_par_spread !== undefined
        ? { quoted_par_spread: q.quoted_par_spread }
        : {}),
      ...(q.quoted_upfront !== undefined
        ? { quoted_upfront: q.quoted_upfront }
        : {}),
      ...(q.running_coupon !== undefined
        ? { running_coupon: q.running_coupon }
        : {}),
    }));

    const apiCreditCurveId = creditCurveSourceMode === 'saved' && selectedCreditCurveId
      ? selectedCreditCurveId
      : 'inline_credit_curve';

    const apiCreditCurve = {
      id: apiCreditCurveId,
      reference_date: asOfDate,
      calendar: 'TARGET',
      day_counter: 'Actual365Fixed',
      recovery_rate: creditCurve.recovery_rate,
      curve_interpolator: 'LogLinear',
      helper_conventions: {
        settlement_days: 0,
        frequency: 'Quarterly',
        business_day_convention: 'Following',
        date_generation_rule: 'TwentiethIMM',
        last_period_day_counter: 'Actual365Fixed',
        settles_accrual: true,
        pays_at_default_time: true,
        rebates_accrual: true,
        helper_model: 'MidPoint',
      },
      ...(creditCurve.flat_hazard_rate !== undefined
        ? { flat_hazard_rate: creditCurve.flat_hazard_rate }
        : { quotes: apiQuotes.map(normalizeCdsQuoteForApi) }),
    };

    // quote_ids reach the orchestrator UNRESOLVED (server-side market-data
    // resolution pulls the value); inline points pass through.
    const resolvedCurvesForApi = curves.map(normalizeCurveForApi);

    const request: CdsRequest = {
      pricing: {
        as_of_date: asOfDate,
        indices: resolvedIndices.map(normalizeIndexDefForApi),
        curves: resolvedCurvesForApi,
        credit_curves: [apiCreditCurve],
        models: [
          {
            id: 'cds_midpoint',
            payload_type: 'CdsModelSpec',
            payload: {
              engine_type: 'MidPoint',
            },
          },
        ],
      },
      cds_list: [{
        cds: {
          side,
          notional,
          running_coupon: spread,
          ...(upfront !== 0 ? { upfront } : {}),
          day_counter: dayCounter,
          business_day_convention: businessDayConvention,
          schedule: {
            calendar,
            effective_date: effectiveDate,
            termination_date: terminationDate,
            frequency,
            convention,
            termination_date_convention: terminationConvention,
            date_generation_rule: dateGenerationRule,
            end_of_month: endOfMonth,
          },
        },
        discounting_curve: 'discount',
        credit_curve_id: apiCreditCurveId,
        model: 'cds_midpoint',
      }],
    };

    return request;
  };

  // Flat CDS trade body persisted as the saved cds's request — the same levers
  // the inline ``cds`` carries (side / notional / running_coupon / schedule).
  // ``persistCdsGraph`` injects ``pricing.{curve_set_id, discount_curve_id,
  // credit_curve_id}`` so the backend's by-reference assembly chains trade →
  // discount curve + credit curve. ``upfront`` is omitted unless explicitly
  // entered (keeps a running-spread CDS off the engine's fairUpfront() path).
  const buildCdsTradeBody = (): Record<string, unknown> => {
    const trade: Record<string, unknown> = {
      side,
      notional,
      running_coupon: spread,
      day_counter: dayCounter,
      business_day_convention: businessDayConvention,
      schedule: {
        calendar,
        effective_date: effectiveDate,
        termination_date: terminationDate,
        frequency,
        convention,
        termination_date_convention: terminationConvention,
        date_generation_rule: dateGenerationRule,
        end_of_month: endOfMonth,
      },
    };
    if (upfront !== 0) trade.upfront = upfront;
    return trade;
  };

  // The credit-curve CreditCurveCreate body — identical to the inline
  // ``credit_curve`` the inline arm builds, so by-ref ↔ inline price the same
  // curve. Carries literal flat_hazard_rate / par-spread points + recovery and
  // never a quote_id (credit curves bypass market data).
  const buildCreditCurveCreate = (): components['schemas']['CreditCurveCreate'] | null => {
    const cc = toThinACreditCurve();
    if (!cc?.inline) return null;
    return cc.inline as components['schemas']['CreditCurveCreate'];
  };

  // What Save writes: the form record, and the priced request that references
  // the chosen discount curve and the saved credit curve by id. An inline
  // credit curve becomes a row owned by this trade.
  const build = async (): Promise<ProductSavePayload<CdsRequest>> => {
    if (!discountCurve) throw new ProductInputError('Choose a discount curve.');
    if (creditCurveSourceMode === 'saved' && !selectedCreditCurve) throw new ProductInputError('Choose a saved credit curve.');
    if (creditCurveSourceMode === 'inline' && creditCurveMode === 'quotes' && spreadPoints.length === 0) {
      throw new ProductInputError('Add at least one credit spread quote.');
    }
    const inputProblem = validateInputs();
    if (inputProblem) throw new ProductInputError(inputProblem);
    const curves = [{
      id: 'discount',
      day_counter: discountCurve.day_counter,
      interpolator: discountCurve.interpolator,
      bootstrap_trait: discountCurve.bootstrap_trait,
      reference_date: discountCurve.reference_date || asOfDate,
      points: discountCurve.points,
    }];
    const curveIndexIds = collectIndexIdsFromCurves(curves);
    const resolvedIndices = await resolveIndexDefs(curveIndexIds);
    const unresolvedIds = missingIndexIds(curveIndexIds, resolvedIndices);
    if (unresolvedIds.length > 0) {
      throw new ProductInputError(`the discount curve uses indices that are not saved: ${unresolvedIds.join(', ')}. Add them in Market Data → Indices.`);
    }
    const request = await buildRequest(curves, resolvedIndices);
    if (!request) throw new ProductInputError('complete the credit curve inputs.');

    const owned: OwnedEntitySpec[] = [];
    let creditRef: string;
    if (creditCurveSourceMode === 'saved' && selectedCreditCurveId) {
      const rowId = await rowIdOf('credit_curve', selectedCreditCurveId);
      if (!rowId) throw new ProductInputError(`the credit curve "${selectedCreditCurveId}" is not saved.`);
      creditRef = rowId;
    } else {
      const body = buildCreditCurveCreate();
      if (!body) throw new ProductInputError('complete the credit curve inputs.');
      const { name: _name, ...rest } = body as Record<string, unknown>;
      owned.push({ role: 'credit', kind: 'credit_curve', body: rest });
      creditRef = ownedPlaceholder('credit');
    }
    const discountRef = curveRefOrInline(discountCurve, () => toThinACurve(curves[0], 'discount'));
    return {
      form: request,
      priced: {
        ...buildCdsTradeBody(),
        pricing: {
          ...(isUuid(discountRef.id) && Object.keys(discountRef).length === 1
            ? { discount_curve_id: discountRef.id }
            : { curves: [discountRef] }),
          credit_curve_id: creditRef,
        },
      },
      owned,
      sourceRefs: buildSourceRefs({
        curveSetId,
        curves: [{ role: 'discount', curveId: discountCurveId }],
        creditCurveId: creditCurveSourceMode === 'saved' ? selectedCreditCurveId : undefined,
      }),
    };
  };

  const validateInputs = (): string | null => {
    if (!(notional > 0)) return 'Notional must be greater than 0.';
    if (!effectiveDate || !terminationDate) return 'Enter the start and maturity dates.';
    if (terminationDate <= effectiveDate) return 'Maturity must be after the start date.';
    return null;
  };

  const editor = useProductEditor<CdsRequest>({
    store: cdsStore,
    routeId: id,
    basePath: '/products/cds',
    pricedIdKey: 'cdsId',
    deriveName: deriveCdsName,
    hydrate,
    build,
  });
  const { markEdited } = editor;

  const handlePrice = async () => {
    const inputProblem = validateInputs();
    if (inputProblem) {
      run.fail(inputProblem);
      return;
    }
    if (!discountCurve) {
      run.fail('Please select a discount curve and valid credit curve');
      return;
    }

    // Price-arm selection. A saved cds (appGraph present)
    // prices by-reference: a minimal {cds_id, as_of} body, and the
    // orchestrator loads the trade + discount/credit curves server-side — so
    // we skip the local curve/credit build entirely. An unsaved cds prices
    // inline, unchanged.
    let request: unknown;
    if (editor.byReference && editor.pricedId) {
      request = { cds_id: editor.pricedId, as_of: asOfDate };
    } else {
      const curves = [{
        id: 'discount',
        day_counter: discountCurve.day_counter,
        interpolator: discountCurve.interpolator,
        bootstrap_trait: discountCurve.bootstrap_trait,
        reference_date: discountCurve.reference_date || asOfDate,
        points: discountCurve.points,
      }];
      const curveIndexIds = collectIndexIdsFromCurves(curves);
      const resolvedIndices = await resolveIndexDefs(curveIndexIds);
      const unresolvedIds = missingIndexIds(curveIndexIds, resolvedIndices);
      if (unresolvedIds.length > 0) {
        run.fail(`Selected discount curve references unknown indices: ${unresolvedIds.join(', ')}. Add them in Market Data -> Indices.`);
        return;
      }
      if (creditCurveSourceMode === 'saved' && !selectedCreditCurve) {
        run.fail('Please select a saved credit curve');
        return;
      }
      // Inline arm: POST the flat-trade-body + top-level curves +
      // top-level credit_curve envelope priced directly by the orchestrator.
      // ``resolvedIndices`` is still needed for the save-flow legacy shape
      // (handleSave -> buildRequest) but the wire body skips market-data index
      // refs entirely; the orchestrator resolves curve helpers itself.
      void resolvedIndices;
      let thinARequest: ReturnType<typeof buildThinARequest>;
      try {
        thinARequest = buildThinARequest(curves);
      } catch (err) {
        // e.g. a legacy Quote Book credit curve without spreads (actionable).
        run.fail(err instanceof Error ? err.message : 'Invalid credit curve');
        return;
      }
      if (!thinARequest) {
        run.fail('Please select a discount curve and valid credit curve');
        return;
      }
      request = thinARequest;
    }

    run.start();

    try {
      const body = snap.withSnapshot(request);
      const response = await priceCds(body, asOfDate);
      const first = response.data?.cds_list?.[0];
      const ok = response.success && first;
      run.finish({
        request: body,
        durationMs: response.duration_ms,
        requestId: response.requestId,
        result: ok ? (first as CdsResultData) : null,
        error: ok ? null : response.error || 'Pricing failed',
        errorInfo: ok ? undefined : response.errorInfo,
      });
    } catch (err) {
      run.fail(err instanceof Error ? err.message : 'Pricing failed');
    }
  };

  // Pre-flight date check: inputs dated after the As-Of hold the price click
  // (with "Set As-Of to <date>" / "Price anyway"); old inline curves get a note.
  const preflight = usePricingPreflight({
    asOf: asOfDate,
    entities: [
      curveSetEntity(getSavedCurveSets().find(cs => cs.id === curveSetId)),
      curveEntity(discountCurve),
    ],
    onSetAsOf: tradeAsOf.setAsOf,
    price: handlePrice,
  });

  const problem = validateInputs();
  const blockers = [...(discountCurve ? [] : ['Choose a discount curve.']), ...(problem ? [problem] : [])];
  const result = run.result;

  return (
    <ProductEditorShell
      editor={editor}
      singular={ui.singular}
      plural={ui.plural}
      subtitle="Credit default swap priced on a discount curve and a credit curve"
      basePath="/products/cds"
      entityPath="/v1/cds"
      namePlaceholder="CDS name…"
      productSlug="cds"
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
                  onChangeCurve={(id, curve) => { setDiscountCurveId(id); setDiscountCurve(curve); }}
                />
              </Field>
              <Field label="Credit curve" htmlFor="cds-credit-source">
                <div className="space-y-2">
                  <OptionSelect
                    id="cds-credit-source"
                    value={creditCurveSourceMode}
                    options={['saved', 'inline']}
                    labels={{ saved: 'Use saved credit curve', inline: 'Inline override in this trade' }}
                    onChange={v => setCreditCurveSourceMode(v as CreditCurveSourceMode)}
                  />
                  {creditCurveSourceMode === 'saved' ? (
                    <div className="flex gap-2">
                      <DatedSelect
                        id="cds-credit-curve"
                        value={selectedCreditCurveId}
                        options={creditCurveOptions}
                        onChange={setSelectedCreditCurveId}
                        asOf={asOfDate}
                        placeholder="Select a credit curve…"
                      />
                      <Link to="/credit-curves" className="whitespace-nowrap rounded-lg border border-line-strong bg-surface-raised px-3 py-2 text-xs font-medium text-fg-secondary hover:bg-surface-sunken">
                        Manage
                      </Link>
                    </div>
                  ) : null}
                </div>
                {creditCurveSourceMode === 'saved' && selectedCreditCurve ? (
                  <p className="mt-1 text-xs text-fg-muted" data-testid="cds-credit-curve-summary">
                    {selectedCreditCurve.source} · recovery {(selectedCreditCurve.recovery_rate * 100).toFixed(2)}% · {selectedCreditCurve.points?.length || 0} points
                  </p>
                ) : null}
              </Field>
              {creditCurveSourceMode === 'inline' ? (
                <FullRow>
                  <div className="rounded-lg border border-line bg-surface p-4" data-testid="cds-inline-credit-curve">
                    <SubHeading>Inline credit curve</SubHeading>
                    <FieldGrid>
                      <Field label="Recovery rate (%)" htmlFor="cds-recovery">
                        <NumberField id="cds-recovery" unit="%" value={recoveryRate} onChange={v => setRecoveryRate(v ?? 0)} min={0} max={100} />
                      </Field>
                      <Field label="Curve" htmlFor="cds-curve-mode">
                        <OptionSelect
                          id="cds-curve-mode"
                          value={creditCurveMode}
                          options={['quotes', 'flat']}
                          labels={{ quotes: 'Bootstrapped from spread quotes', flat: 'Flat hazard rate' }}
                          onChange={v => setCreditCurveMode(v as CreditCurveMode)}
                        />
                      </Field>
                      {creditCurveMode === 'flat' ? (
                        <Field label="Flat hazard rate (%)" htmlFor="cds-hazard">
                          <NumberField id="cds-hazard" unit="%" value={flatHazardRate} onChange={v => setFlatHazardRate(v ?? 0)} min={0} />
                        </Field>
                      ) : null}
                    </FieldGrid>
                    {creditCurveMode === 'quotes' ? (
                      <div className="mt-4">
                        <div className="mb-2 flex items-center justify-between">
                          <p className="text-xs text-fg-muted">Credit spread quotes (tenor and spread)</p>
                          <Button size="sm" onClick={addSpreadPoint}>Add point</Button>
                        </div>
                        <div className="space-y-2">
                          {spreadPoints.map((row, i) => (
                            <div key={i} className="grid grid-cols-12 items-end gap-2">
                              <div className="col-span-3">
                                <Field label="Tenor" htmlFor={`cds-pt-n-${i}`}>
                                  <NumberField id={`cds-pt-n-${i}`} integer value={row.tenor_number} onChange={v => updateSpreadPoint(i, { tenor_number: v ?? 0 })} />
                                </Field>
                              </div>
                              <div className="col-span-3">
                                <Field label="Unit" htmlFor={`cds-pt-u-${i}`}>
                                  <OptionSelect id={`cds-pt-u-${i}`} value={row.tenor_time_unit} options={TIME_UNITS} onChange={v => updateSpreadPoint(i, { tenor_time_unit: v as TimeUnit })} />
                                </Field>
                              </div>
                              <div className="col-span-4">
                                <Field label="Spread (bp)" htmlFor={`cds-pt-s-${i}`}>
                                  <NumberField id={`cds-pt-s-${i}`} unit="bp" value={row.spread} onChange={v => updateSpreadPoint(i, { spread: v ?? 0 })} />
                                </Field>
                              </div>
                              <div className="col-span-2">
                                <Button className="w-full" onClick={() => removeSpreadPoint(i)}>Remove</Button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </FullRow>
              ) : null}
            </PricingContextCard>

            <TradeSection title="Trade terms">
              <FieldGrid>
                <Field label="Protection side" htmlFor="cds-side">
                  <OptionSelect
                    id="cds-side"
                    value={side}
                    options={['Buyer', 'Seller']}
                    labels={{ Buyer: 'Buyer (buys protection)', Seller: 'Seller (sells protection)' }}
                    onChange={v => setSide(v as ProtectionSide)}
                  />
                </Field>
                <NotionalField id="cds-notional" currency={discountCurve?.currency} value={notional} onChange={v => setNotional(v ?? 0)} />
                <Field label="Running spread (bp)" htmlFor="cds-spread">
                  <NumberField id="cds-spread" unit="bp" value={spread} onChange={v => setSpread(v ?? 0)} />
                </Field>
                <Field label="Upfront (% of notional)" htmlFor="cds-upfront">
                  <NumberField id="cds-upfront" unit="%" value={upfront} onChange={v => setUpfront(v ?? 0)} />
                </Field>
                <DayCountField id="cds-dc" value={dayCounter} onChange={setDayCounter} />
                <Field label="Currency">
                  <ReadOnlyValue>{discountCurve?.currency || '—'} (from the discount curve)</ReadOnlyValue>
                </Field>
              </FieldGrid>
            </TradeSection>

            <TradeSection title="Schedule">
              <FieldGrid>
                <ScheduleFields
                  idPrefix="cds"
                  rules={DATE_GENERATION_RULES}
                  value={{
                    start: effectiveDate,
                    end: terminationDate,
                    frequency,
                    calendar,
                    convention,
                    terminationConvention,
                    rule: dateGenerationRule,
                  }}
                  onChange={patch => {
                    if (patch.start !== undefined) setEffectiveDate(patch.start);
                    if (patch.end !== undefined) setTerminationDate(patch.end);
                    if (patch.frequency !== undefined) setFrequency(patch.frequency);
                    if (patch.calendar !== undefined) setCalendar(patch.calendar);
                    if (patch.convention !== undefined) setConvention(patch.convention);
                    if (patch.terminationConvention !== undefined) setTerminationConvention(patch.terminationConvention);
                    if (patch.rule !== undefined) setDateGenerationRule(patch.rule);
                  }}
                />
                <PaymentFields idPrefix="cds" convention={businessDayConvention} onConvention={setBusinessDayConvention} />
                <Field label="End of month">
                  <CheckField id="cds-eom" checked={endOfMonth} onChange={setEndOfMonth}>
                    Roll on the month end
                  </CheckField>
                </Field>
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
              requestFileName={`cds-request-${asOfDate}`}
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
            emptyHint="Set the CDS inputs and click Price."
            npv={formatAmount(result?.npv, discountCurve?.currency)}
            npvNote={`Value to the protection ${side === 'Buyer' ? 'buyer' : 'seller'}; positive is in your favour.`}
            metrics={[
              { label: 'Fair spread', value: formatBp(result?.fair_spread) },
              { label: 'Fair upfront', value: formatPercent(result?.fair_upfront) },
              { label: 'Default leg NPV', value: formatAmount(result?.default_leg_npv, discountCurve?.currency) },
              { label: 'Premium leg NPV', value: formatAmount(result?.premium_leg_npv, discountCurve?.currency) },
            ]}
          />
        }
      />
    </ProductEditorShell>
  );
}
