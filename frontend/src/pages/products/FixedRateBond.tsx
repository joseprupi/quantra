import { missingIndexIds } from '../../lib/builtinIndices';
// Fixed Rate Bond Pricing Page
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import CurveSetSelector from '../../components/products/CurveSetSelector';
import { usePricingPreflight } from '../../components/products/PricingDateCheck';
import { curveEntity, curveSetEntity } from '../../lib/dateCoherence';
import { getSavedCurveSets } from '../../lib/storage/curveSets';
import PricingResults, { bondFlowLegs, type BondResultData } from '../../components/products/PricingResults';
import { Curve, IndexDef, collectIndexRefIds } from '../../lib/types';
import { priceFixedBond } from '../../lib/api/bondPricingService';
import { curveBodyForApi, normalizeCurveForApi } from '../../lib/api-normalizers';
import { deriveFixedBondName, fixedBondTradeStore, type FixedBondForm } from '../../lib/storage/bonds';
import type { StoredEntry } from '../../lib/storage/wrappedStore';
import { buildSourceRefs } from '../../lib/storage/sourceRefs';
import NumberField from '../../components/ui/NumberField';
import ProductEditorShell from '../../components/products/ProductEditorShell';
import { ProductInputError, useProductEditor, type ProductSavePayload } from '../../components/products/useProductEditor';
import { curveRefOrInline, marketSelectionOf, savedCurve } from '../../components/products/marketRefs';
import { addYears, spotDate } from '../../components/products/tradeDefaults';
import { indexStore, storedToRateIndexDef } from '../../lib/storage/indices';
import { entityUi } from '../../components/ui/entityUi';
import {
  CheckField,
  DayCountField,
  Field,
  FieldGrid,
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

interface BondParams {
  settlementDays: number;
  faceAmount: number;
  couponRate: number;
  accrualDayCounter: string;
  paymentConvention: string;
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

interface YieldParams {
  dayCounter: string;
  compounding: string;
  frequency: string;
}

const FREQUENCIES = ['Annual', 'Semiannual', 'Quarterly', 'Monthly'];
// The pricer reports a Macaulay duration, which QuantLib only computes for a
// compounded yield: the backend accepts 'Compounded' only.
const COMPOUNDINGS = ['Compounded'];
const DATE_GEN_RULES = ['Backward', 'Forward', 'Zero', 'ThirdWednesday', 'Twentieth', 'TwentiethIMM', 'CDS', 'OldCDS'];

function findInvalidNumbers(value: any, path: string[] = []): string[] {
  const issues: string[] = [];
  if (value === null) {
    issues.push(path.join('.') || '(root)');
    return issues;
  }
  if (typeof value === 'number' && Number.isNaN(value)) {
    issues.push(path.join('.') || '(root)');
    return issues;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      issues.push(...findInvalidNumbers(v, [...path, `[${i}]`]));
    });
    return issues;
  }
  if (typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => {
      issues.push(...findInvalidNumbers(v, [...path, k]));
    });
  }
  return issues;
}

/** Resolve IndexDef objects for any IndexRef ids used by curve points */
async function resolveIndexDefsFromCurve(curve: Curve): Promise<IndexDef[]> {
  const ids = collectIndexRefIds(curve.points || []);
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

export default function FixedRateBondPricer() {
  const ui = entityUi.fixedRateBond;
  const { id } = useParams();
  const tradeAsOf = useTradeAsOf();
  // A chosen market snapshot fixes the As-Of to its date.
  const snap = tradeAsOf.snap;
  const asOfDate = tradeAsOf.asOf;
  // Dates: issue on the spot date, maturity five years later.
  const today = spotDate(asOfDate);
  const fiveYearsLater = addYears(today, 5);
  // Curve selection
  const [curveSetId, setCurveSetId] = useState('');
  const [discountCurveId, setDiscountCurveId] = useState('');
  const [discountCurve, setDiscountCurve] = useState<Curve | null>(null);
  
  // Bond parameters
  const [bond, setBond] = useState<BondParams>({
    settlementDays: 2,
    faceAmount: 100,
    couponRate: 0.05,
    accrualDayCounter: 'ActualActualBond',
    paymentConvention: 'ModifiedFollowing',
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
  
  // Yield calculation params
  const [yieldParams, setYieldParams] = useState<YieldParams>({
    dayCounter: 'Actual360',
    compounding: 'Compounded',
    frequency: 'Annual',
  });
  
  // Pricing options
  
  // Results
  const run = usePriceRun<BondResultData>();
  
  // Put a saved bond into the form: terms from the record, the discount curve
  // from what the trade prices on.
  const hydrate = async (entry: StoredEntry<FixedBondForm>, priced: Record<string, unknown> | null) => {
    const saved = entry.request;
    setBond({
      settlementDays: saved.settlementDays,
      faceAmount: saved.faceAmount,
      couponRate: saved.couponRate,
      accrualDayCounter: saved.accrualDayCounter,
      paymentConvention: saved.paymentConvention,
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
    const sel = await marketSelectionOf(entry.sourceRefs, priced, ['discount']);
    const disc = savedCurve(sel.curves.discount) ?? savedCurve(saved.discountCurveId);
    setCurveSetId(sel.curveSetId);
    setDiscountCurveId(disc?.id ?? saved.discountCurveId ?? '');
    setDiscountCurve(disc);
    setYieldParams({
      dayCounter: saved.yieldDayCounter,
      compounding: 'Compounded',
      frequency: saved.yieldFrequency,
    });
    run.reset();
  };
  
  const validateInputs = (): string | null => {
    if (!discountCurve) return 'Choose a discount curve.';
    if (!(bond.faceAmount > 0)) return 'Face amount must be greater than 0.';
    if (!bond.issueDate || !bond.terminationDate) return 'Enter the issue and maturity dates.';
    if (bond.terminationDate <= bond.effectiveDate) return 'Maturity must be after the start date.';
    return null;
  };

  // What Save writes: the form record, and the priced request with the
  // discount curve referenced by id.
  const build = async (): Promise<ProductSavePayload<FixedBondForm>> => {
    const problem = validateInputs();
    if (problem) throw new ProductInputError(problem);
    const disc = discountCurve as Curve;
    const ref = curveRefOrInline(disc, () => toThinACurve(disc, 'discount'));
    return {
      form: {
        settlementDays: bond.settlementDays,
        faceAmount: bond.faceAmount,
        couponRate: bond.couponRate,
        accrualDayCounter: bond.accrualDayCounter,
        paymentConvention: bond.paymentConvention,
        redemption: bond.redemption,
        issueDate: bond.issueDate,
        effectiveDate: bond.effectiveDate,
        terminationDate: bond.terminationDate,
        frequency: bond.frequency,
        calendar: bond.calendar,
        convention: bond.convention,
        terminationDateConvention: bond.terminationDateConvention,
        endOfMonth: bond.endOfMonth,
        dateGenerationRule: bond.dateGenerationRule,
        discountCurveId,
        yieldDayCounter: yieldParams.dayCounter,
        yieldCompounding: yieldParams.compounding,
        yieldFrequency: yieldParams.frequency,
      },
      priced: {
        ...buildFixedTradeBody(),
        pricing: Object.keys(ref).length === 1 ? { discount_curve_id: ref.id } : { curves: [ref] },
      },
      sourceRefs: buildSourceRefs({ curveSetId, curves: [{ role: 'discount', curveId: discountCurveId }] }),
    };
  };

  const editor = useProductEditor<FixedBondForm>({
    store: fixedBondTradeStore,
    routeId: id,
    basePath: '/products/fixed-rate-bond',
    pricedIdKey: 'bondId',
    deriveName: deriveFixedBondName,
    hydrate,
    build,
  });

  const updateBond = (field: keyof BondParams, value: any) => {
    setBond(prev => ({ ...prev, [field]: value }));
  };
  
  // Map a portal-shaped curve onto the orchestrator's inline CurveRef
  // (which forbids extra fields). Only the fields CurveRef accepts
  // (name/currency/day_counter/reference_date/points/body) appear here;
  // interpolator + bootstrap_trait ride inside ``body`` (curveBodyForApi —
  // the backend reads them from body.*). Points pass through normalizeCurvePointForApi so legacy
  // ``tenor_number``/``tenor_time_unit`` becomes ``tenor: {n, unit}``;
  // ``quote_id``s are forwarded unresolved.
  const toThinACurve = (curve: Curve, role: 'discount' = 'discount'): any => {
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

  // Inline POST body for ``POST /v1/price/bonds/fixed``.
  // Flat trade body the backend reads + a single
  // role-tagged top-level discount curve. Uses the canonical
  // ``coupon_rate`` field name.
  // Flat trade body persisted as the saved bond's request — the same levers
  // the inline ``bond`` carries (canonical ``coupon_rate``).
  // ``persistBondFixedGraph`` injects ``pricing.{curve_set_id,
  // discount_curve_id}`` (the verified read-path).
  const buildFixedTradeBody = (): Record<string, unknown> => ({
    face_amount: bond.faceAmount,
    coupon_rate: bond.couponRate,
    settlement_days: bond.settlementDays,
    redemption: bond.redemption,
    issue_date: bond.issueDate,
    effective_date: bond.effectiveDate,
    termination_date: bond.terminationDate,
    // Every convention on screen goes on the wire (backend reads them all;
    // engine enum names). Nothing shown is silently replaced by a default.
    frequency: bond.frequency,
    calendar: bond.calendar,
    convention: bond.convention,
    termination_date_convention: bond.terminationDateConvention,
    date_generation_rule: bond.dateGenerationRule,
    end_of_month: bond.endOfMonth,
    accrual_day_counter: bond.accrualDayCounter,
    payment_convention: bond.paymentConvention,
    yield: {
      day_counter: yieldParams.dayCounter,
      compounding: yieldParams.compounding,
      frequency: yieldParams.frequency,
    },
  });

  const buildThinARequest = (): Record<string, any> | null => {
    if (!discountCurve) return null;
    return {
      bond: buildFixedTradeBody(),
      curves: [toThinACurve(discountCurve, 'discount')],
      as_of: asOfDate,
    };
  };

  const handlePrice = async () => {
    const problem = validateInputs();
    if (problem) {
      run.fail(problem);
      return;
    }

    run.start();
    try {
      // Price-arm selection. Saved → by-reference
      // {bond_id, as_of}; the orchestrator loads the trade + discount curve
      // server-side. Unsaved → inline, unchanged.
      let request: any;
      if (editor.byReference && editor.pricedId) {
        request = { bond_id: editor.pricedId, as_of: asOfDate };
      } else {
        // Resolve indices referenced by curve points so the user can be told
        // before the request goes out. The inline wire body skips market-data index refs.
        const resolvedIndices = await resolveIndexDefsFromCurve(discountCurve!);
        const referencedIds = collectIndexRefIds(discountCurve!.points || []);
        if (missingIndexIds(referencedIds, resolvedIndices).length > 0) {
          run.fail('Selected curve references indices that are not available. Add them in Market Data → Indices.');
          return;
        }

        // Inline POST body for ``POST /v1/price/bonds/fixed`` — flat trade
        // body + role-tagged top-level discount curve. ``coupon_rate`` is
        // canonical; curve points carry ``quote_id`` unresolved.
        const inline = buildThinARequest();
        if (!inline) {
          run.fail('Please select a discount curve');
          return;
        }
        const invalidNumbers = findInvalidNumbers(inline);
        if (invalidNumbers.length > 0) {
          run.fail(`Request contains null/NaN values at: ${invalidNumbers.slice(0, 6).join(', ')}${invalidNumbers.length > 6 ? '…' : ''}`);
          return;
        }
        request = inline;
      }

      const body = snap.withSnapshot(request);
      const response = await priceFixedBond(body, asOfDate);
      const ok = response.success && response.data?.bonds?.[0];
      run.finish({
        request: body,
        durationMs: response.duration_ms,
        requestId: response.requestId,
        result: ok ? (response.data!.bonds![0] as BondResultData) : null,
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
  const result = run.result;
  const set = <K extends keyof BondParams>(key: K) => (value: BondParams[K]) => updateBond(key, value);

  return (
    <ProductEditorShell
      editor={editor}
      singular={ui.singular}
      plural={ui.plural}
      subtitle="Fixed-coupon bond priced on a discount curve"
      basePath="/products/fixed-rate-bond"
      entityPath="/v1/bonds/fixed"
      namePlaceholder="Bond name…"
      productSlug="fixed-rate-bonds"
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
            </PricingContextCard>

            <TradeSection title="Bond terms">
              <FieldGrid>
                <NotionalField id="bond-face" label="Face amount" currency={discountCurve?.currency} value={bond.faceAmount} onChange={v => updateBond('faceAmount', v ?? 0)} />
                <Field label="Coupon rate (%)" htmlFor="bond-coupon">
                  <NumberField id="bond-coupon" unit="%" value={bond.couponRate} onChange={v => updateBond('couponRate', v ?? 0)} />
                </Field>
                <Field label="Redemption (% of face)" htmlFor="bond-redemption">
                  <NumberField id="bond-redemption" value={bond.redemption} onChange={v => updateBond('redemption', v ?? 0)} />
                </Field>
                <Field label="Settlement days" htmlFor="bond-settlement-days">
                  <NumberField id="bond-settlement-days" integer value={bond.settlementDays} onChange={v => updateBond('settlementDays', v ?? 2)} min={0} />
                </Field>
                <DayCountField id="bond-accrual-dc" label="Accrual day count" value={bond.accrualDayCounter} onChange={set('accrualDayCounter')} />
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
                  frequencies={FREQUENCIES}
                  value={{
                    start: bond.effectiveDate,
                    end: bond.terminationDate,
                    frequency: bond.frequency,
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
                      ...(patch.frequency !== undefined ? { frequency: patch.frequency } : {}),
                      ...(patch.calendar !== undefined ? { calendar: patch.calendar } : {}),
                      ...(patch.convention !== undefined ? { convention: patch.convention } : {}),
                      ...(patch.terminationConvention !== undefined ? { terminationDateConvention: patch.terminationConvention } : {}),
                      ...(patch.rule !== undefined ? { dateGenerationRule: patch.rule } : {}),
                    }))
                  }
                />
                <PaymentFields idPrefix="bond" convention={bond.paymentConvention} onConvention={set('paymentConvention')} />
                <Field label="End of month">
                  <CheckField id="bond-eom" checked={bond.endOfMonth} onChange={v => updateBond('endOfMonth', v)}>
                    Roll on the month end
                  </CheckField>
                </Field>
              </FieldGrid>
            </TradeSection>

            <TradeSection title="Yield">
              <FieldGrid>
                <DayCountField id="bond-yield-dc" value={yieldParams.dayCounter} onChange={v => setYieldParams(p => ({ ...p, dayCounter: v }))} />
                <Field label="Compounding" htmlFor="bond-yield-comp">
                  <OptionSelect id="bond-yield-comp" value={yieldParams.compounding} options={COMPOUNDINGS} onChange={v => setYieldParams(p => ({ ...p, compounding: v }))} />
                </Field>
                <Field label="Compounding frequency" htmlFor="bond-yield-freq">
                  <OptionSelect id="bond-yield-freq" value={yieldParams.frequency} options={FREQUENCIES} onChange={v => setYieldParams(p => ({ ...p, frequency: v }))} />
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
              requestFileName={`fixed-rate-bond-request-${asOfDate}`}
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
        detail={result && bondFlowLegs(result).length > 0 ? <FlowsCard fileName="fixed-bond-flows" legs={bondFlowLegs(result)} /> : null}
      />
    </ProductEditorShell>
  );
}
