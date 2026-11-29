import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import CurveSetSelector from '../../components/products/CurveSetSelector';
import { usePricingPreflight } from '../../components/products/PricingDateCheck';
import { curveEntity, curveSetEntity } from '../../lib/dateCoherence';
import { getSavedCurveSets } from '../../lib/storage/curveSets';
import IndexPicker from '../../components/curves/IndexPicker';
import { Curve, IndexDef, IndexRef, FREQUENCIES } from '../../lib/types';
import { priceIrSwap } from '../../lib/api/irSwapPricingService';
import type { SwapFlow } from '../../lib/api/orchestrator';
import ProductResult from '../../components/products/ProductResult';
import { curveBodyForApi, normalizeCurveForApi, normalizeIndexDefForApi } from '../../lib/api-normalizers';
import { indexStore, storedToRateIndexDef, type StoredIndexSpec } from '../../lib/storage/indices';
import { IrSwapRequest, deriveIrSwapName, irSwapStore } from '../../lib/storage/swaps';
import { buildSourceRefs } from '../../lib/storage/sourceRefs';
import type { StoredEntry } from '../../lib/storage/wrappedStore';
import NumberField from '../../components/ui/NumberField';
import ProductEditorShell from '../../components/products/ProductEditorShell';
import { ProductInputError, useProductEditor } from '../../components/products/useProductEditor';
import { curveRefOrInline, marketSelectionOf, savedCurve } from '../../components/products/marketRefs';
import { formatAmount, formatBp, formatPercent } from '../../components/products/productFormat';
import {
  addYears,
  defaultRateIndex,
  isOvernightIndex,
  spotDate,
  swapConventionsForIndex,
} from '../../components/products/tradeDefaults';
import { entityUi } from '../../components/ui/entityUi';
import {
  CheckField,
  DayCountField,
  Field,
  FieldGrid,
  FieldNote,
  FlowsCard,
  NotionalField,
  OptionSelect,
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

type SwapSide = 'Payer' | 'Receiver';

interface SwapResultData {
  npv?: number;
  fair_rate?: number;
  fair_spread?: number;
  fixed_leg_npv?: number;
  floating_leg_npv?: number;
  fixed_leg_flows?: SwapFlow[];
  floating_leg_flows?: SwapFlow[];
}

const BASE_PATH = '/products/ir-swap';

/** Every input of the vanilla swap form. Numbers are stored as the API decimals. */
interface SwapForm {
  swapType: SwapSide;
  notional: number | null;
  fixedRate: number | null;
  spread: number | null;
  indexId: string;
  effectiveDate: string;
  terminationDate: string;
  calendar: string;
  convention: string;
  terminationConvention: string;
  paymentConvention: string;
  dateGenerationRule: string;
  fixedFrequency: string;
  fixedDayCounter: string;
  floatFrequency: string;
  floatDayCounter: string;
  fixingDays: number;
  includeFlows: boolean;
}

function defaultForm(asOf: string): SwapForm {
  const start = spotDate(asOf);
  return {
    swapType: 'Payer',
    notional: 1_000_000,
    fixedRate: 0.025,
    spread: 0,
    indexId: '',
    effectiveDate: start,
    terminationDate: addYears(start, 5),
    calendar: 'TARGET',
    convention: 'ModifiedFollowing',
    terminationConvention: 'ModifiedFollowing',
    paymentConvention: 'ModifiedFollowing',
    dateGenerationRule: 'Backward',
    fixedFrequency: 'Annual',
    fixedDayCounter: 'Thirty360',
    floatFrequency: 'Semiannual',
    floatDayCounter: 'Actual360',
    fixingDays: 2,
    includeFlows: true,
  };
}

function scheduleOf(f: SwapForm, frequency: string) {
  return {
    calendar: f.calendar,
    effective_date: f.effectiveDate,
    termination_date: f.terminationDate,
    frequency,
    convention: f.convention,
    termination_date_convention: f.terminationConvention,
    date_generation_rule: f.dateGenerationRule,
  };
}

/** The legacy form record (kept so saved trades from every version open). */
function toFormRecord(f: SwapForm, asOf: string, indexDef: IndexDef | null): IrSwapRequest {
  return {
    pricing: {
      as_of_date: asOf,
      ...(indexDef ? { indices: [normalizeIndexDefForApi(indexDef)] } : {}),
    },
    swaps: [
      {
        vanilla_swap: {
          swap_type: f.swapType,
          fixed_leg: {
            notional: f.notional,
            rate: f.fixedRate,
            day_counter: f.fixedDayCounter,
            payment_convention: f.paymentConvention,
            schedule: scheduleOf(f, f.fixedFrequency),
          },
          floating_leg: {
            notional: f.notional,
            index: { id: f.indexId },
            spread: f.spread,
            day_counter: f.floatDayCounter,
            payment_convention: f.paymentConvention,
            fixing_days: f.fixingDays,
            in_arrears: false,
            schedule: scheduleOf(f, f.floatFrequency),
          },
        },
      },
    ],
    include_flows: f.includeFlows,
  };
}

function fromFormRecord(req: IrSwapRequest, base: SwapForm): SwapForm {
  const row = (req?.swaps?.[0] ?? {}) as Record<string, any>;
  const v = row.vanilla_swap ?? {};
  const fx = v.fixed_leg ?? {};
  const fl = v.floating_leg ?? {};
  const fs = fx.schedule ?? {};
  const ls = fl.schedule ?? {};
  return {
    ...base,
    swapType: v.swap_type ?? base.swapType,
    notional: fx.notional ?? base.notional,
    fixedRate: fx.rate ?? base.fixedRate,
    spread: fl.spread ?? base.spread,
    indexId: fl.index?.id ?? base.indexId,
    effectiveDate: fs.effective_date ?? base.effectiveDate,
    terminationDate: fs.termination_date ?? base.terminationDate,
    calendar: fs.calendar ?? base.calendar,
    convention: fs.convention ?? base.convention,
    terminationConvention: fs.termination_date_convention ?? base.terminationConvention,
    paymentConvention: fx.payment_convention ?? base.paymentConvention,
    dateGenerationRule: fs.date_generation_rule ?? base.dateGenerationRule,
    fixedFrequency: fs.frequency ?? base.fixedFrequency,
    fixedDayCounter: fx.day_counter ?? base.fixedDayCounter,
    floatFrequency: ls.frequency ?? base.floatFrequency,
    floatDayCounter: fl.day_counter ?? base.floatDayCounter,
    fixingDays: fl.fixing_days ?? base.fixingDays,
    includeFlows: req?.include_flows ?? base.includeFlows,
  };
}

/** Curve inline in a pricing request (the engine id is the saved curve id). */
function thinCurve(curve: Curve, role: 'discount' | 'forwarding') {
  const normalized = normalizeCurveForApi(curve);
  const out: Record<string, unknown> = { name: curve.id || curve.name || role, points: normalized.points };
  if (curve.currency) out.currency = curve.currency;
  if (curve.day_counter) out.day_counter = curve.day_counter;
  if (curve.reference_date) out.reference_date = curve.reference_date;
  const body = curveBodyForApi(curve, role);
  if (Object.keys(body).length > 0) out.body = body;
  return out;
}

export default function IrSwap() {
  const { id } = useParams();
  const ui = entityUi.swap;
  const tradeAsOf = useTradeAsOf();
  // A chosen market snapshot fixes the As-Of to its date.
  const snap = tradeAsOf.snap;
  const asOfDate = tradeAsOf.asOf;

  const [form, setForm] = useState<SwapForm>(() => defaultForm(asOfDate));
  const set = <K extends keyof SwapForm>(key: K, value: SwapForm[K]) => setForm(f => ({ ...f, [key]: value }));
  const [indices, setIndices] = useState<StoredIndexSpec[]>([]);
  const [indexTouched, setIndexTouched] = useState(false);

  const [curveSetId, setCurveSetId] = useState('');
  const [discountCurveId, setDiscountCurveId] = useState('');
  const [discountCurve, setDiscountCurve] = useState<Curve | null>(null);
  const [useSameCurve, setUseSameCurve] = useState(true);
  const [forecastCurveId, setForecastCurveId] = useState('');
  const [forecastCurve, setForecastCurve] = useState<Curve | null>(null);

  const run = usePriceRun<SwapResultData>();

  useEffect(() => {
    void indexStore.getAll().then(setIndices);
  }, []);

  const rateIndices = useMemo(() => indices.filter(i => i.type === 'IBOR' || i.type === 'Overnight'), [indices]);
  const selectedIndex = rateIndices.find(i => i.id === form.indexId) ?? null;
  const indexDef = selectedIndex ? storedToRateIndexDef(selectedIndex) : null;
  const currency = selectedIndex?.currency || discountCurve?.currency || '';

  /** Apply an index and the conventions that go with it. */
  const applyIndex = useCallback((spec: StoredIndexSpec) => {
    const c = swapConventionsForIndex(spec);
    setForm(f => ({
      ...f,
      indexId: spec.id,
      calendar: c.calendar,
      fixedFrequency: c.fixedFrequency,
      fixedDayCounter: c.fixedDayCounter,
      floatFrequency: c.floatFrequency,
      floatDayCounter: c.floatDayCounter,
      paymentConvention: c.paymentConvention,
      convention: c.paymentConvention,
      terminationConvention: c.paymentConvention,
      fixingDays: spec.fixing_days ?? 2,
    }));
  }, []);

  const editor = useProductEditor<IrSwapRequest>({
    store: irSwapStore,
    routeId: id,
    basePath: BASE_PATH,
    pricedIdKey: 'swapId',
    deriveName: deriveIrSwapName,
    hydrate: async (entry: StoredEntry<IrSwapRequest>, priced) => {
      setForm(fromFormRecord(entry.request, defaultForm(asOfDate)));
      setIndexTouched(true);
      setDatesTouched(true);
      const sel = await marketSelectionOf(entry.sourceRefs, priced, ['discount', 'forward']);
      setCurveSetId(sel.curveSetId);
      const disc = savedCurve(sel.curves.discount);
      const fwd = savedCurve(sel.curves.forward ?? sel.curves.forwarding);
      setDiscountCurveId(disc?.id ?? '');
      setDiscountCurve(disc);
      setUseSameCurve(!fwd || fwd.id === disc?.id);
      setForecastCurveId(fwd && fwd.id !== disc?.id ? fwd.id : '');
      setForecastCurve(fwd && fwd.id !== disc?.id ? fwd : null);
      run.reset();
    },
    build: async () => {
      const problems = Object.values(validate());
      if (problems.length > 0) throw new ProductInputError(problems.join(' '));
      return {
        form: toFormRecord(form, asOfDate, indexDef),
        priced: buildPricedRequest(),
        sourceRefs: buildSourceRefs({
          curveSetId,
          curves: [
            { role: 'discount', curveId: discountCurveId },
            ...(useSameCurve ? [] : [{ role: 'forward', curveId: forecastCurveId }]),
          ],
        }),
      };
    },
  });

  // A new trade starts on an index in the currency of the chosen discount
  // curve (or the first saved one), with that index's conventions.
  useEffect(() => {
    if (!editor.freshNew || indexTouched || rateIndices.length === 0) return;
    const pick = defaultRateIndex(rateIndices, discountCurve?.currency);
    if (pick && pick.id !== form.indexId) applyIndex(pick);
  }, [editor.freshNew, indexTouched, rateIndices, discountCurve?.currency, form.indexId, applyIndex]);

  // A new trade's dates follow the As-Of until the user edits them.
  const [datesTouched, setDatesTouched] = useState(false);
  useEffect(() => {
    if (!editor.freshNew || datesTouched) return;
    const start = spotDate(asOfDate);
    setForm(f => ({ ...f, effectiveDate: start, terminationDate: addYears(start, 5) }));
  }, [editor.freshNew, datesTouched, asOfDate]);

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (!discountCurve) e.discountCurve = 'Choose a discount curve.';
    if (!useSameCurve && !forecastCurve) e.forwardCurve = 'Choose a forecast curve, or tick single curve.';
    if (!form.indexId) e.index = 'Choose a floating index.';
    if (form.notional === null || !(form.notional > 0)) e.notional = 'Notional must be greater than 0.';
    if (form.fixedRate === null) e.fixedRate = 'Enter the fixed rate.';
    if (form.spread === null) e.spread = 'Enter the spread (0 for none).';
    if (!form.effectiveDate || !form.terminationDate) e.dates = 'Enter the start and maturity dates.';
    else if (form.terminationDate <= form.effectiveDate) e.dates = 'Maturity must be after the start date.';
    return e;
  };
  const problems = validate();

  const buildTradeBody = (): Record<string, unknown> => ({
    notional: form.notional,
    fixed_rate: form.fixedRate,
    swap_type: form.swapType,
    effective_date: form.effectiveDate,
    termination_date: form.terminationDate,
    fixed_leg: {
      day_counter: form.fixedDayCounter,
      payment_convention: form.paymentConvention,
      schedule: scheduleOf(form, form.fixedFrequency),
    },
    floating_leg: {
      spread: form.spread,
      // An overnight leg accrues on the index day count.
      ...(isOvernightIndex(selectedIndex) ? {} : { day_counter: form.floatDayCounter }),
      payment_convention: form.paymentConvention,
      schedule: scheduleOf(form, form.floatFrequency),
    },
    ...(indexDef ? { pricing: { indices: [normalizeIndexDefForApi(indexDef)] } } : {}),
  });

  const pricedCurves = (): Curve[] => {
    if (!discountCurve) throw new ProductInputError('Choose a discount curve.');
    if (useSameCurve) return [discountCurve];
    if (!forecastCurve) throw new ProductInputError('Choose a forecast curve.');
    return [discountCurve, forecastCurve];
  };

  /** The request the saved trade prices by id: the trade, plus references to the chosen curves. */
  const buildPricedRequest = (): Record<string, unknown> => {
    const trade = buildTradeBody();
    const curves = pricedCurves().map((c, i) =>
      curveRefOrInline(c, () => thinCurve(c, i === 0 ? 'discount' : 'forwarding')),
    );
    const pricing = (trade.pricing as Record<string, unknown> | undefined) ?? {};
    return { ...trade, pricing: { ...pricing, curves } };
  };

  const handlePrice = async () => {
    if (Object.keys(problems).length > 0) {
      run.fail(Object.values(problems).join(' '));
      return;
    }
    run.start();
    try {
      const request = editor.byReference && editor.pricedId
        ? { swap_id: editor.pricedId, as_of: snap.asOf }
        : {
            swap: buildTradeBody(),
            curves: pricedCurves().map((c, i) => thinCurve(c, i === 0 ? 'discount' : 'forwarding')),
            as_of: snap.asOf,
          };
      const body = snap.withSnapshot(request);
      const response = await priceIrSwap(body, snap.asOf);
      const ok = response.success && response.data?.swaps?.[0];
      run.finish({
        request: body,
        durationMs: response.duration_ms,
        requestId: response.requestId,
        result: ok ? (response.data!.swaps![0] as SwapResultData) : null,
        error: ok ? null : response.error || 'Pricing failed',
        errorInfo: ok ? undefined : response.errorInfo,
      });
    } catch (err) {
      run.fail(err instanceof Error ? err.message : 'Pricing failed');
    }
  };

  const preflight = usePricingPreflight({
    asOf: snap.asOf,
    entities: [
      curveSetEntity(getSavedCurveSets().find(cs => cs.id === curveSetId)),
      curveEntity(discountCurve),
      !useSameCurve ? curveEntity(forecastCurve) : null,
    ],
    onSetAsOf: tradeAsOf.setAsOf,
    price: handlePrice,
  });

  const shown = (key: string) => (problems[key] && editor.dirty ? problems[key] : null);
  const result = run.result;

  return (
    <ProductEditorShell
      editor={editor}
      singular={ui.singular}
      plural={ui.plural}
      subtitle="Vanilla fixed-for-floating interest rate swap"
      basePath={BASE_PATH}
      entityPath="/v1/swaps/ir"
      namePlaceholder="Swap name…"
      productSlug="ir-swaps"
      lastRun={run}
    >
      <TradeLayout
        inputs={
          <>
            <PricingContextCard
              asOf={tradeAsOf}
              preflight={preflight.panel}
              warnings={
                selectedIndex && discountCurve?.currency && discountCurve.currency !== selectedIndex.currency ? (
                  <FieldNote tone="warn">
                    The index {selectedIndex.id} is in {selectedIndex.currency} but the discount curve is in {discountCurve.currency}.
                  </FieldNote>
                ) : null
              }
            >
              <Field label="Discount curve" error={shown('discountCurve')}>
                <CurveSetSelector
                  asOf={snap.asOf}
                  label=""
                  curveRole="discount"
                  curveSetId={curveSetId}
                  curveId={discountCurveId}
                  onChangeCurveSet={csId => setCurveSetId(csId)}
                  onChangeCurve={(cid, curve) => { setDiscountCurveId(cid); setDiscountCurve(curve); }}
                />
              </Field>
              <Field
                label="Forecast curve"
                error={shown('forwardCurve')}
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
                    asOf={snap.asOf}
                    label=""
                    curveRole="forward"
                    curveSetId={curveSetId}
                    curveId={forecastCurveId}
                    onChangeCurveSet={csId => setCurveSetId(csId)}
                    onChangeCurve={(cid, curve) => { setForecastCurveId(cid); setForecastCurve(curve); }}
                  />
                )}
              </Field>
            </PricingContextCard>

            <TradeSection title="Trade terms">
              <FieldGrid>
                <Field label="Direction" htmlFor="swap-side">
                  <OptionSelect
                    id="swap-side"
                    value={form.swapType}
                    options={['Payer', 'Receiver']}
                    labels={{ Payer: 'Payer (pay fixed, receive floating)', Receiver: 'Receiver (receive fixed, pay floating)' }}
                    onChange={v => set('swapType', v as SwapSide)}
                  />
                </Field>
                <NotionalField id="swap-notional" currency={currency} value={form.notional} onChange={v => set('notional', v)} error={shown('notional')} />
                <Field label="Fixed rate (%)" htmlFor="swap-rate" error={shown('fixedRate')}>
                  <NumberField
                    id="swap-rate"
                    unit="%"
                    value={form.fixedRate}
                    onChange={v => set('fixedRate', v)}
                    warn={v => (Math.abs(v) > 0.5 ? 'Unusually large rate: check the value (percent).' : null)}
                  />
                </Field>
                <div>
                  <IndexPicker
                    label="Floating index"
                    value={{ id: form.indexId } as IndexRef}
                    onChange={(ref: IndexRef, def: IndexDef) => {
                      setIndexTouched(true);
                      void indexStore.getAll().then(all => {
                        setIndices(all);
                        const spec = all.find(i => i.id === ref.id);
                        if (spec) applyIndex(spec);
                        else set('indexId', def.id);
                      });
                    }}
                  />
                  {shown('index') ? <FieldNote tone="error">{shown('index')}</FieldNote> : null}
                </div>
                <Field label="Floating spread (bp)" htmlFor="swap-spread" error={shown('spread')}>
                  <NumberField id="swap-spread" unit="bp" value={form.spread} onChange={v => set('spread', v)} />
                </Field>
                <Field label="Currency">
                  <ReadOnlyValue testId="swap-currency">{currency || '—'} (from the index)</ReadOnlyValue>
                </Field>
              </FieldGrid>
            </TradeSection>

            <TradeSection title="Schedule">
              <FieldGrid>
                <ScheduleFields
                  idPrefix="swap"
                  tenor
                  value={{
                    start: form.effectiveDate,
                    end: form.terminationDate,
                    calendar: form.calendar,
                    convention: form.convention,
                    terminationConvention: form.terminationConvention,
                    rule: form.dateGenerationRule,
                  }}
                  onChange={patch =>
                    setForm(f => ({
                      ...f,
                      ...(patch.start !== undefined ? { effectiveDate: patch.start } : {}),
                      ...(patch.end !== undefined ? { terminationDate: patch.end } : {}),
                      ...(patch.calendar !== undefined ? { calendar: patch.calendar } : {}),
                      ...(patch.convention !== undefined ? { convention: patch.convention } : {}),
                      ...(patch.terminationConvention !== undefined ? { terminationConvention: patch.terminationConvention } : {}),
                      ...(patch.rule !== undefined ? { dateGenerationRule: patch.rule } : {}),
                    }))
                  }
                  onDatesTouched={() => setDatesTouched(true)}
                  datesError={shown('dates')}
                />
                <PaymentFields idPrefix="swap" convention={form.paymentConvention} onConvention={v => set('paymentConvention', v)} />
              </FieldGrid>
            </TradeSection>

            <TradeSection title="Legs">
              <FieldGrid cols={4}>
                <Field label="Fixed leg frequency" htmlFor="swap-fixed-freq">
                  <OptionSelect id="swap-fixed-freq" value={form.fixedFrequency} options={FREQUENCIES} onChange={v => set('fixedFrequency', v)} />
                </Field>
                <DayCountField id="swap-fixed-dc" label="Fixed leg day count" value={form.fixedDayCounter} onChange={v => set('fixedDayCounter', v)} />
                <Field label="Floating leg frequency" htmlFor="swap-float-freq">
                  <OptionSelect id="swap-float-freq" value={form.floatFrequency} options={FREQUENCIES} onChange={v => set('floatFrequency', v)} />
                </Field>
                {!isOvernightIndex(selectedIndex) ? (
                  <DayCountField id="swap-float-dc" label="Floating leg day count" value={form.floatDayCounter} onChange={v => set('floatDayCounter', v)} />
                ) : (
                  <Field label="Floating leg day count">
                    <ReadOnlyValue>{selectedIndex?.day_counter || '—'} (the index day count)</ReadOnlyValue>
                  </Field>
                )}
              </FieldGrid>
              <CheckField id="swap-include-flows" checked={form.includeFlows} onChange={v => set('includeFlows', v)}>
                Return the cash flows
              </CheckField>
            </TradeSection>

            <PriceBar
              onPrice={preflight.requestPrice}
              loading={run.loading}
              blockers={Object.values(problems)}
              heldReason={preflight.heldReason}
              unsavedEdits={editor.edited && Boolean(editor.pricedId)}
              durationMs={run.durationMs}
              requestId={run.requestId}
              pricedAt={run.pricedAt}
              lastRequest={run.request}
              requestFileName={`ir-swap-request-${snap.asOf}`}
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
            emptyHint="Set the swap inputs and click Price."
            npv={formatAmount(result?.npv, currency)}
            npvNote={`Value to this side (${form.swapType === 'Payer' ? 'pays fixed, receives floating' : 'receives fixed, pays floating'}); positive is in your favour.`}
            metrics={[
              { label: 'Fair rate', value: formatPercent(result?.fair_rate) },
              { label: 'Fair spread', value: formatBp(result?.fair_spread) },
              { label: 'Fixed leg NPV', value: formatAmount(result?.fixed_leg_npv, currency) },
              { label: 'Floating leg NPV', value: formatAmount(result?.floating_leg_npv, currency) },
            ]}
          />
        }
        detail={
          result && form.includeFlows ? (
            <FlowsCard
              fileName="swap-flows"
              legs={[
                { key: 'fixed', label: 'Fixed leg', flows: (result.fixed_leg_flows ?? []) as unknown as Array<Record<string, unknown>> },
                { key: 'floating', label: 'Floating leg', flows: (result.floating_leg_flows ?? []) as unknown as Array<Record<string, unknown>> },
              ]}
            />
          ) : null
        }
      />
    </ProductEditorShell>
  );
}
