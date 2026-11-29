import { missingIndexIds } from '../../lib/builtinIndices';
// Floating Rate Bond Pricing Page
import { useState, useEffect } from 'react';
import { useParams } from 'react-router-dom';
import CurveSetSelector from '../../components/products/CurveSetSelector';
import { usePricingPreflight } from '../../components/products/PricingDateCheck';
import { curveEntity, curveSetEntity } from '../../lib/dateCoherence';
import { getSavedCurveSets } from '../../lib/storage/curveSets';
import PricingResults, { bondFlowLegs, type BondResultData } from '../../components/products/PricingResults';
import IndexPicker from '../../components/curves/IndexPicker';
import { Curve, IndexRef, IndexDef, collectIndexRefIds } from '../../lib/types';
import { priceFloatingBond } from '../../lib/api/bondPricingService';
import type { components } from '../../lib/api/_generated/orchestrator';
import { curveBodyForApi, normalizeCurveForApi } from '../../lib/api-normalizers';
import { deriveFloatingBondName, floatingBondTradeStore, type FloatingBondForm } from '../../lib/storage/bonds';
import type { StoredEntry } from '../../lib/storage/wrappedStore';
import { ownedPlaceholder, type OwnedEntitySpec } from '../../lib/storage/wrappedStoreTrades';
import { buildSourceRefs } from '../../lib/storage/sourceRefs';
import NumberField from '../../components/ui/NumberField';
import ProductEditorShell from '../../components/products/ProductEditorShell';
import { ProductInputError, useProductEditor, type ProductSavePayload } from '../../components/products/useProductEditor';
import { curveRefOrInline, marketSelectionOf, pricedString, savedCurve } from '../../components/products/marketRefs';
import { businessIdOf, rowIdOf } from '../../components/products/entityIds';
import { addYears, defaultRateIndex, spotDate } from '../../components/products/tradeDefaults';
import { indexStore, storedToRateIndexDef } from '../../lib/storage/indices';
import { toInlineIndexRef } from '../../lib/api/inlineIndexRef';
import { frnFrequencyFor, frnIndexFrequency, type FrnFrequencyMode } from '../../lib/frnFrequency';
import { entityUi } from '../../components/ui/entityUi';
import {
  CheckField,
  DayCountField,
  Field,
  FieldGrid,
  FlowsCard,
  NotionalField,
  PaymentFields,
  PriceBar,
  PricingContextCard,
  ReadOnlyValue,
  ScheduleFields,
  TradeLayout,
  TradeSection,
  inputClass,
  usePriceRun,
  useTradeAsOf,
} from '../../components/products/frame';

interface FloatingBondParams {
  settlementDays: number;
  faceAmount: number;
  spread: number;
  accrualDayCounter: string;
  paymentConvention: string;
  fixingDays: number;
  inArrears: boolean;
  redemption: number;
  issueDate: string;
  effectiveDate: string;
  terminationDate: string;
  frequency: string;
  calendar: string;
  convention: string;
  terminationDateConvention: string;
  endOfMonth: boolean;
  dateGenerationRule: string;
}

const FREQUENCIES = ['Annual', 'Semiannual', 'Quarterly', 'Monthly'];
const DATE_GEN_RULES = ['Forward', 'Backward', 'Zero', 'ThirdWednesday', 'Twentieth', 'TwentiethIMM', 'CDS', 'OldCDS'];
// The FRN form has no yield block: the backend reports yield / duration in
// these conventions (its documented defaults), sent explicitly and shown.
const FRN_YIELD = { day_counter: 'Actual360', compounding: 'Compounded', frequency: 'Annual' } as const;

/** Resolve IndexDef objects for a list of index IDs (saved → skip) */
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

export default function FloatingRateBondPricer() {
  const ui = entityUi.floatingRateBond;
  const { id } = useParams();
  const tradeAsOf = useTradeAsOf();
  // A chosen market snapshot fixes the As-Of to its date.
  const snap = tradeAsOf.snap;
  const asOfDate = tradeAsOf.asOf;
  // Issue on the spot date, so the first fixing is not in the past.
  const today = spotDate(asOfDate);
  const fiveYearsLater = addYears(today, 5);
  
  // Curve selection
  const [curveSetId, setCurveSetId] = useState('');
  const [discountCurveId, setDiscountCurveId] = useState('');
  const [discountCurve, setDiscountCurve] = useState<Curve | null>(null);
  const [forecastCurveId, setForecastCurveId] = useState('');
  const [forecastCurve, setForecastCurve] = useState<Curve | null>(null);
  const [useSameCurve, setUseSameCurve] = useState(true);
  
  // Bond parameters
  const [bond, setBond] = useState<FloatingBondParams>({
    settlementDays: 2,
    faceAmount: 100,
    spread: 0.001, // 10 bps
    accrualDayCounter: 'Actual360',
    paymentConvention: 'ModifiedFollowing',
    fixingDays: 2,
    inArrears: false,
    redemption: 100,
    issueDate: today,
    effectiveDate: today,
    terminationDate: fiveYearsLater,
    frequency: 'Semiannual',
    calendar: 'TARGET',
    convention: 'ModifiedFollowing',
    terminationDateConvention: 'ModifiedFollowing',
    endOfMonth: false,
    dateGenerationRule: 'Forward',
  });
  
  // Index reference (points to an IndexDef id)
  const [indexRef, setIndexRef] = useState<IndexRef>({ id: '' });
  // Coupon frequency follows the index tenor unless the user overrides it.
  const [frequencyMode, setFrequencyMode] = useState<FrnFrequencyMode>('index');
  const [indexFrequency, setIndexFrequency] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (!indexRef.id) { setIndexFrequency(null); return; }
    indexStore.getAll().then(specs => {
      const spec = specs.find(sp => sp.id === indexRef.id);
      if (alive) setIndexFrequency(spec ? frnIndexFrequency(spec) : null);
    });
    return () => { alive = false; };
  }, [indexRef.id]);
  useEffect(() => {
    setBond(prev => {
      const next = frnFrequencyFor(frequencyMode, indexFrequency, prev.frequency);
      return next === prev.frequency ? prev : { ...prev, frequency: next };
    });
  }, [frequencyMode, indexFrequency]);
  
  // Pricing options
  
  // Results
  const run = usePriceRun<BondResultData>();
  
  // Put a saved bond into the form: terms from the record, the curves and
  // the index from what the trade prices on.
  const hydrate = async (entry: StoredEntry<FloatingBondForm>, priced: Record<string, unknown> | null) => {
        const saved = entry.request;
        {
          setBond({
            settlementDays: saved.settlementDays,
            faceAmount: saved.faceAmount,
            spread: saved.spread,
            accrualDayCounter: saved.accrualDayCounter,
            paymentConvention: saved.paymentConvention,
            fixingDays: saved.fixingDays,
            inArrears: saved.inArrears,
            redemption: saved.redemption,
            issueDate: saved.issueDate,
            effectiveDate: saved.effectiveDate,
            terminationDate: saved.terminationDate,
            frequency: saved.frequency,
            calendar: saved.calendar,
            convention: saved.convention,
            terminationDateConvention: saved.terminationDateConvention ?? saved.convention,
            endOfMonth: saved.endOfMonth ?? false,
            dateGenerationRule: saved.dateGenerationRule,
          });
          // Load index ref — use saved indexRefId if available, else fallback to EURIBOR_6M
          if ((saved as any).indexRefId) {
            setIndexRef({ id: (saved as any).indexRefId });
          }
          // Keep the stored frequency: only bonds saved while following the
          // index keep following it; older saves load as overridden.
          setFrequencyMode(saved.frequencyFollowsIndex ? 'index' : 'overridden');
          const sel = await marketSelectionOf(entry.sourceRefs, priced, ['discount', 'projection']);
          const disc = savedCurve(sel.curves.discount) ?? savedCurve(saved.discountCurveId);
          const fwd = savedCurve(sel.curves.projection ?? sel.curves.forward) ?? savedCurve(saved.forecastCurveId);
          setCurveSetId(sel.curveSetId);
          setDiscountCurveId(disc?.id ?? '');
          setDiscountCurve(disc);
          setUseSameCurve(!fwd || fwd.id === disc?.id);
          setForecastCurveId(fwd && fwd.id !== disc?.id ? fwd.id : '');
          setForecastCurve(fwd && fwd.id !== disc?.id ? fwd : null);
          const indexRow = pricedString(priced, 'index_id', 'indexId');
          const savedIndex = entry.sourceRefs?.indexId ?? (indexRow ? await businessIdOf('index', indexRow) : null);
          if (savedIndex) setIndexRef({ id: savedIndex });
          run.reset();
        }
  };
  
  const validateInputs = (): string | null => {
    if (!discountCurve) return 'Choose a discount curve.';
    if (!useSameCurve && !forecastCurve) return 'Choose a forecast curve, or tick single curve.';
    if (!indexRef.id) return 'Choose the floating index.';
    if (!bond.frequency) return `Pick a coupon frequency: index ${indexRef.id} has a non-standard tenor.`;
    if (!(bond.faceAmount > 0)) return 'Face amount must be greater than 0.';
    if (!bond.issueDate || !bond.terminationDate) return 'Enter the issue and maturity dates.';
    if (bond.terminationDate <= bond.effectiveDate) return 'Maturity must be after the start date.';
    return null;
  };

  // What Save writes: the form record, and the priced request with the curves
  // and the saved index referenced by id. An index that is not saved becomes a
  // row owned by this bond.
  const build = async (): Promise<ProductSavePayload<FloatingBondForm>> => {
    const problem = validateInputs();
    if (problem) throw new ProductInputError(problem);
    const disc = discountCurve as Curve;
    const fwd = useSameCurve ? disc : (forecastCurve as Curve);
    const owned: OwnedEntitySpec[] = [];
    let indexId = await rowIdOf('index', indexRef.id);
    if (!indexId) {
      const [def] = await resolveIndexDefs([indexRef.id]);
      if (!def) throw new ProductInputError(`the index "${indexRef.id}" is not saved.`);
      const { name: _name, ...body } = buildIndexCreate(def) as unknown as Record<string, unknown>;
      owned.push({ role: 'index', kind: 'index', body });
      indexId = ownedPlaceholder('index');
    }
    const curveRefs = [disc, fwd].map((c, i) => curveRefOrInline(c, () => toThinACurve(c, i === 0 ? 'discount' : 'projection')));
    const byId = curveRefs.every(r => Object.keys(r).length === 1);
    return {
      form: {
        settlementDays: bond.settlementDays,
        faceAmount: bond.faceAmount,
        spread: bond.spread,
        accrualDayCounter: bond.accrualDayCounter,
        paymentConvention: bond.paymentConvention,
        fixingDays: bond.fixingDays,
        inArrears: bond.inArrears,
        redemption: bond.redemption,
        issueDate: bond.issueDate,
        effectiveDate: bond.effectiveDate,
        terminationDate: bond.terminationDate,
        frequency: bond.frequency,
        calendar: bond.calendar,
        convention: bond.convention,
        terminationDateConvention: bond.terminationDateConvention,
        endOfMonth: bond.endOfMonth,
        frequencyFollowsIndex: frequencyMode === 'index',
        dateGenerationRule: bond.dateGenerationRule,
        indexPeriodNumber: 0,
        indexPeriodTimeUnit: '',
        indexSettlementDays: 0,
        indexCalendar: '',
        indexBusinessDayConvention: '',
        indexEndOfMonth: false,
        indexDayCounter: '',
        indexRefId: indexRef.id,
        discountCurveId,
        forecastCurveId,
        useSameCurve,
      },
      priced: {
        ...buildFloatingTradeBody(),
        pricing: {
          ...(byId
            ? { discount_curve_id: curveRefs[0].id, forecast_curve_id: curveRefs[1].id }
            : { curves: curveRefs }),
          index_id: indexId,
        },
      },
      owned,
      sourceRefs: buildSourceRefs({
        curveSetId,
        curves: [
          { role: 'discount', curveId: discountCurveId },
          ...(useSameCurve ? [] : [{ role: 'projection', curveId: forecastCurveId }]),
        ],
        indexId: owned.length === 0 ? indexRef.id : undefined,
      }),
    };
  };

  const editor = useProductEditor<FloatingBondForm>({
    store: floatingBondTradeStore,
    routeId: id,
    basePath: '/products/floating-rate-bond',
    pricedIdKey: 'bondId',
    deriveName: deriveFloatingBondName,
    hydrate,
    build,
  });

  // A new bond starts on a saved IBOR index in the discount curve's currency.
  useEffect(() => {
    if (!editor.freshNew || indexRef.id) return;
    void indexStore.getAll().then(all => {
      const ibor = all.filter(i => i.type === 'IBOR');
      const pick = defaultRateIndex(ibor, discountCurve?.currency);
      if (pick) setIndexRef({ id: pick.id });
    });
  }, [editor.freshNew, indexRef.id, discountCurve?.currency]);

  const updateBond = (field: keyof FloatingBondParams, value: any) => {
    setBond(prev => ({ ...prev, [field]: value }));
  };
  
  // Map a portal-shaped curve onto the orchestrator's inline CurveRef
  // (which forbids extra fields). Role-tagged via ``body.role``
  // so the backend maps the entry onto discount / projection.
  // Points pass through normalizeCurvePointForApi so legacy
  // ``tenor_number``/``tenor_time_unit`` becomes ``tenor: {n, unit}``;
  // ``quote_id``s are forwarded unresolved.
  const toThinACurve = (curve: Curve, role: 'discount' | 'projection'): any => {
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

  // Build the top-level inline IndexRef (extra="forbid", inline mode
  // requires both ``kind`` and ``body``). The body carries the index
  // conventions (tenor / fixing-days / calendar / day-counter / BDC),
  // matching the engine's per-product ``_index_*`` readers. Inline
  // ``name`` becomes the engine-facing index id (inline indices
  // have no UUID, so the resolved index name is the registry key).
  const toThinAIndex = toInlineIndexRef;

  // Inline POST body for ``POST /v1/price/bonds/floating``.
  // Flat trade body the backend reads + two
  // role-tagged top-level curves (discount + projection) + a top-level
  // ``index`` (the FloatingBondPriceRequest validator requires the
  // index override in inline mode). The orchestrator builds
  // ``rates.indices`` as the union of the per-trade index plus the
  // helpers' default forwarding index — no extra registry plumbing
  // needed from the portal.
  const buildThinARequest = (indexDef: IndexDef): Record<string, any> => {
    // Always send TWO role-tagged curves — the bonds assembler requires a
    // distinct ``role=projection`` ref for inline floating bonds. When the
    // user picked "single-curve mode", we send the same curve content
    // under both roles (the assembler short-circuits the projection
    // materialisation when both refs point at the same row, so this
    // costs nothing extra on the wire).
    const projectionSource = useSameCurve ? discountCurve! : (forecastCurve || discountCurve!);
    const curves: Record<string, any>[] = [
      toThinACurve(discountCurve!, 'discount'),
      toThinACurve(projectionSource, 'projection'),
    ];
    return {
      bond: buildFloatingTradeBody(),
      curves,
      index: toThinAIndex(indexDef),
      as_of: asOfDate,
    };
  };

  // Flat trade body persisted as the saved bond's request — the same
  // levers the inline ``bond`` carries. ``persistBondFloatingGraph``
  // injects ``pricing.{curve_set_id, discount_curve_id, forecast_curve_id,
  // index_id}`` (the verified read-path: discount + projection roles
  // + the projection index).
  const buildFloatingTradeBody = (): Record<string, unknown> => ({
    face_amount: bond.faceAmount,
    spread: bond.spread,
    fixing_days: bond.fixingDays,
    in_arrears: bond.inArrears,
    settlement_days: bond.settlementDays,
    redemption: bond.redemption,
    issue_date: bond.issueDate,
    effective_date: bond.effectiveDate,
    termination_date: bond.terminationDate,
    // Every convention on screen goes on the wire (engine enum names);
    // `spread` (decimal) is required by the backend.
    frequency: bond.frequency,
    calendar: bond.calendar,
    convention: bond.convention,
    termination_date_convention: bond.terminationDateConvention,
    date_generation_rule: bond.dateGenerationRule,
    end_of_month: bond.endOfMonth,
    accrual_day_counter: bond.accrualDayCounter,
    payment_convention: bond.paymentConvention,
    yield: { ...FRN_YIELD },
  });

  // Build the persisted IndexCreate body. The stored index ``kind``
  // is constrained to {IBOR, Overnight, Inflation}, whereas the inline IndexRef
  // uses the engine discriminator ({IborIndex, OvernightIndex}). Map to the
  // column form for the persisted row; the backend normalises both back to
  // the same engine IndexType (``IborIndex``/``Ibor`` and
  // an unrecognised kind both resolve to ``Ibor``), so by-ref ↔ inline price
  // the same index. Everything else mirrors the inline ``toThinAIndex`` body.
  const buildIndexCreate = (def: IndexDef): components['schemas']['IndexCreate'] => {
    const ref = toThinAIndex(def);
    const columnKind: Record<string, string> = { IborIndex: 'IBOR', OvernightIndex: 'Overnight' };
    return { ...ref, kind: columnKind[ref.kind] ?? ref.kind } as components['schemas']['IndexCreate'];
  };

  // The two role-tagged curves to persist (discount + projection). When
  // single-curve mode is on, the projection persists the discount content
  // under role=projection (mirrors the inline arm; the assembler reuses the
  // row when both refs match). Caller guards ``discountCurve`` non-null.

  /** Send the price request and show the outcome. */
  const send = async (request: Record<string, unknown>) => {
    const body = snap.withSnapshot(request);
    const response = await priceFloatingBond(body, asOfDate);
    const ok = response.success && response.data?.bonds?.[0];
    run.finish({
      request: body,
      durationMs: response.duration_ms,
      requestId: response.requestId,
      result: ok ? (response.data!.bonds![0] as BondResultData) : null,
      error: ok ? null : response.error || 'Pricing failed',
      errorInfo: ok ? undefined : response.errorInfo,
    });
  };

  const handlePrice = async () => {
    const problem = validateInputs();
    if (problem) {
      run.fail(problem);
      return;
    }

    run.start();

    // By-reference arm: {bond_id, as_of}; the
    // orchestrator loads the trade + discount/projection curves + index
    // server-side. Skips the entire local curve/index/fixings build below.
    if (editor.byReference && editor.pricedId) {
      try {
        await send({ bond_id: editor.pricedId, as_of: asOfDate });
      } catch (err) {
        run.fail(err instanceof Error ? err.message : 'Pricing failed');
      }
      return;
    }

    // Inline arm: the guards above already returned if the discount
    // curve was missing — re-assert for the type-narrower past the early return.
    if (!discountCurve) {
      run.fail('Please select a discount curve');
      return;
    }

    try {
      // Honour the seasoned-bond fixing requirement client-side so the user
      // sees a clear message before the request goes out.
      // Fixings come only from the stored index (server-side), never from
      // browser storage: two browsers must price the same bond identically.
      const indexFixingsById = new Map(
        (await indexStore.getAll())
          .filter(i => Array.isArray(i.fixings) && i.fixings.length > 0)
          .map(i => [
            i.id,
            i.fixings!.filter(f => f.date <= asOfDate).map(f => ({ date: f.date, value: f.value })),
          ])
      );
      const fixingsById = new Map<string, { date: string; value: number }[]>();
      for (const [id, series] of indexFixingsById) {
        if (series.length > 0) fixingsById.set(id, series);
      }

      const indexFixings = fixingsById.get(indexRef.id) || [];
      // An index that reads its fixings from a market-data series gets them
      // server-side (a missing one is the backend's typed 422).
      const readsSeries = (await indexStore.getAll()).some(i => i.id === indexRef.id && !!i.fixings_source);
      if (asOfDate > bond.effectiveDate && indexFixings.length === 0 && !readsSeries) {
        run.fail(`Missing ${indexRef.id} fixings for a seasoned bond. Add fixings to index ${indexRef.id} in Market Data → Indices, or price with an as-of date on/before the effective date.`);
        return;
      }

      // Resolve IndexDef for the referenced index so we (a) verify it
      // exists locally and (b) lift its conventions into the inline
      // IndexRef the orchestrator validator requires (rates.indices
      // is rebuilt server-side as the union of the per-trade index plus
      // the helpers' default; the portal doesn't need to send the helper
      // refs anymore).
      const actualForecastCurveForRoles = useSameCurve ? null : forecastCurve;
      const allIndexIds = Array.from(new Set([
        indexRef.id,
        ...collectIndexRefIds(discountCurve.points || []),
        ...collectIndexRefIds(actualForecastCurveForRoles?.points || []),
      ]));
      const resolvedIndices = await resolveIndexDefs(allIndexIds);
      const unresolvedIds = missingIndexIds(allIndexIds, resolvedIndices);
      if (unresolvedIds.length > 0) {
        run.fail(`Selected curve references unknown indices: ${unresolvedIds.join(', ')}. Add them in Market Data → Indices.`);
        return;
      }
      const projectionIndexDef = resolvedIndices.find(d => d.id === indexRef.id);
      if (!projectionIndexDef) {
        run.fail(`Selected index ${indexRef.id} is not available. Add it in Market Data → Indices.`);
        return;
      }
      const projectionFixings = fixingsById.get(projectionIndexDef.id) || [];
      const indexWithFixings = projectionFixings.length > 0
        ? { ...projectionIndexDef, fixings: projectionFixings }
        : projectionIndexDef;

      await send(buildThinARequest(indexWithFixings));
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
      !useSameCurve ? curveEntity(forecastCurve) : null,
    ],
    onSetAsOf: tradeAsOf.setAsOf,
    price: handlePrice,
  });

  const problem = validateInputs();
  const result = run.result;
  const set = <K extends keyof FloatingBondParams>(key: K) => (value: FloatingBondParams[K]) => updateBond(key, value);

  return (
    <ProductEditorShell
      editor={editor}
      singular={ui.singular}
      plural={ui.plural}
      subtitle="Floating-rate note priced on discount and forecast curves"
      basePath="/products/floating-rate-bond"
      entityPath="/v1/bonds/floating"
      namePlaceholder="Bond name…"
      productSlug="floating-rate-bonds"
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
            </PricingContextCard>

            <TradeSection title="Bond terms">
              <FieldGrid>
                <NotionalField id="bond-face" label="Face amount" currency={discountCurve?.currency} value={bond.faceAmount} onChange={v => updateBond('faceAmount', v ?? 0)} />
                <div>
                  <IndexPicker
                    label="Floating index"
                    value={indexRef}
                    onChange={(ref: IndexRef, _def: IndexDef) => setIndexRef(ref)}
                    filter="Ibor"
                  />
                </div>
                <Field label="Spread (bp)" htmlFor="bond-spread">
                  <NumberField id="bond-spread" unit="bp" value={bond.spread} onChange={v => updateBond('spread', v ?? 0)} />
                </Field>
                <Field label="Redemption (% of face)" htmlFor="bond-redemption">
                  <NumberField id="bond-redemption" value={bond.redemption} onChange={v => updateBond('redemption', v ?? 0)} />
                </Field>
                <Field label="Settlement days" htmlFor="bond-settlement-days">
                  <NumberField id="bond-settlement-days" integer value={bond.settlementDays} onChange={v => updateBond('settlementDays', v ?? 2)} min={0} />
                </Field>
                <Field label="Fixing days" htmlFor="bond-fixing-days">
                  <NumberField id="bond-fixing-days" integer value={bond.fixingDays} onChange={v => updateBond('fixingDays', v ?? 2)} min={0} />
                </Field>
                <DayCountField id="bond-accrual-dc" label="Accrual day count" value={bond.accrualDayCounter} onChange={set('accrualDayCounter')} />
                <Field label="Fixing">
                  <CheckField id="bond-in-arrears" checked={bond.inArrears} onChange={v => updateBond('inArrears', v)}>
                    In arrears
                  </CheckField>
                </Field>
                <Field label="Currency">
                  <ReadOnlyValue>{discountCurve?.currency || '—'} (from the discount curve)</ReadOnlyValue>
                </Field>
              </FieldGrid>
            </TradeSection>

            <TradeSection title="Schedule">
              <FieldGrid>
                <Field label="Issue date" htmlFor="bond-issue">
                  <input id="bond-issue" type="date" value={bond.issueDate} onChange={e => updateBond('issueDate', e.target.value)} className={inputClass} />
                </Field>
                <ScheduleFields
                  idPrefix="bond"
                  rules={DATE_GEN_RULES}
                  show={{ frequency: false }}
                  value={{
                    start: bond.effectiveDate,
                    end: bond.terminationDate,
                    calendar: bond.calendar,
                    convention: bond.convention,
                    terminationConvention: bond.terminationDateConvention,
                    rule: bond.dateGenerationRule,
                  }}
                  onChange={patch =>
                    setBond(b => ({
                      ...b,
                      ...(patch.start !== undefined ? { effectiveDate: patch.start } : {}),
                      ...(patch.end !== undefined ? { terminationDate: patch.end } : {}),
                      ...(patch.calendar !== undefined ? { calendar: patch.calendar } : {}),
                      ...(patch.convention !== undefined ? { convention: patch.convention } : {}),
                      ...(patch.terminationConvention !== undefined ? { terminationDateConvention: patch.terminationConvention } : {}),
                      ...(patch.rule !== undefined ? { dateGenerationRule: patch.rule } : {}),
                    }))
                  }
                >
                  <Field label="Frequency" htmlFor="bond-freq">
                    <select
                      id="bond-freq"
                      value={bond.frequency}
                      onChange={e => { setFrequencyMode('overridden'); updateBond('frequency', e.target.value); }}
                      className={inputClass}
                    >
                      {!bond.frequency && <option value="">— pick a frequency —</option>}
                      {Array.from(new Set([...FREQUENCIES, ...(bond.frequency ? [bond.frequency] : [])])).map(f => (
                        <option key={f} value={f}>{f}</option>
                      ))}
                    </select>
                    <p className="mt-1 text-xs text-fg-muted" data-testid="frn-frequency-mode">
                      {frequencyMode === 'index'
                        ? (indexFrequency ? `Follows index (${indexRef.id} tenor)` : `Index ${indexRef.id} has a non-standard tenor: pick a frequency`)
                        : 'Overridden'}
                      {frequencyMode === 'overridden' && (
                        <button type="button" className="ml-2 text-accent hover:underline" onClick={() => setFrequencyMode('index')}>
                          Follow index
                        </button>
                      )}
                    </p>
                  </Field>
                </ScheduleFields>
                <PaymentFields idPrefix="bond" convention={bond.paymentConvention} onConvention={set('paymentConvention')} />
                <Field label="End of month">
                  <CheckField id="bond-eom" checked={bond.endOfMonth} onChange={v => updateBond('endOfMonth', v)}>
                    Roll on the month end
                  </CheckField>
                </Field>
              </FieldGrid>
            </TradeSection>

            <PriceBar
              onPrice={preflight.requestPrice}
              loading={run.loading}
              blockers={problem ? [problem] : []}
              heldReason={preflight.heldReason}
              unsavedEdits={editor.edited && Boolean(editor.pricedId)}
              durationMs={run.durationMs}
              requestId={run.requestId}
              pricedAt={run.pricedAt}
              lastRequest={run.request}
              requestFileName={`floating-rate-bond-request-${asOfDate}`}
            />
          </>
        }
        results={
          <PricingResults
            loading={run.loading}
            error={run.error}
            errorInfo={run.errorInfo}
            result={result}
            durationMs={run.durationMs}
            snapshot={snap.pricedSnapshot}
            currency={discountCurve?.currency}
            faceAmount={bond.faceAmount}
          />
        }
        detail={result && bondFlowLegs(result).length > 0 ? <FlowsCard fileName="floating-bond-flows" legs={bondFlowLegs(result)} /> : null}
      />
    </ProductEditorShell>
  );
}
