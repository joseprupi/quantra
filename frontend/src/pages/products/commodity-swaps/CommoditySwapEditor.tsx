// Commodity swap: two legs side by side, priced on the engine after every
// referenced commodity curve is built from its stored quotes. A saved swap
// without unsaved edits is priced by id; otherwise the form's trade is sent
// inline (its curves, spot prices and discount curves still by id).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { EntityEditorShell, deletedFromVersions, useEntityEditor, type EntityAdapter } from '../../../components/entity';
import { usePricingPreflight } from '../../../components/products/PricingDateCheck';
import ProductResult from '../../../components/products/ProductResult';
import { formatAmount } from '../../../components/products/productFormat';
import { FlowsCard, PriceBar, PricingContextCard, TradeLayout, TradeSection, useTradeAsOf } from '../../../components/products/frame';
import * as crud from '../../../lib/api/crud';
import { unwrapResult } from '../../../lib/api/apiError';
import { mapEnvelopeToErrorInfo } from '../../../lib/api/errorEnvelope';
import {
  COMMODITY_SWAPS_PATH,
  priceCommoditySwap,
  quoteDeltasOf,
  readSwapRefusal,
  swapRefusalLead,
  type CommodityCurveResponse,
  type SwapRefusal,
  type CommodityObservation,
  type CommoditySwapPriceRequest,
  type CommoditySwapPriceResponse,
  type SpotPriceResponse,
} from '../../../lib/api/commodities';
import { getAsOfDate } from '../../../lib/asOfDate';
import { curveEntity, type DatedEntity } from '../../../lib/dateCoherence';
import { downloadJson, slugFileName } from '../../../lib/download';
import type { PricingErrorInfo } from '../../../lib/quantra-types';
import { listAll } from '../../market-data/commodities/adapters';
import { useRateCurves } from '../../market-data/commodities/RateCurvePicker';
import LegEditor, { LegMarketFields, priceCurrency, type LegNote } from './LegEditor';
import { CurveBuildCardsView, CurvesUsed, DeltasChart, FlowsTable, QuoteDeltasCharts } from './SwapResultView';
import { blankSwapForm, commonPricingAvailability, priceRequest, setDirection, swapFormFromApi, swapProblems, tradeFromForm, type CommoditySwapForm, type LegForm } from './swapForm';

export const commoditySwapAdapter: EntityAdapter<CommoditySwapForm> = {
  thing: 'commodity swap',
  listPath: '/products/commodity-swaps',
  editorPath: id => `/products/commodity-swaps/${id}`,
  getId: f => f.id,
  getName: f => f.name,
  setName: (f, name) => ({ ...f, name }),
  async load(id) {
    const res = await crud.commoditySwaps.get(id);
    if (!res.ok && res.httpStatus === 404) return null;
    return swapFormFromApi(unwrapResult(res));
  },
  blank: () => blankSwapForm(getAsOfDate()),
  prepareCopy: (f, name) => ({ ...f, id: undefined, name }),
  async create(f, { reason }) {
    return swapFormFromApi(unwrapResult(await crud.commoditySwaps.create({ name: f.name.trim(), ...tradeFromForm(f) }, { changeReason: reason })));
  },
  async update(f, _saved, { reason }) {
    return swapFormFromApi(unwrapResult(await crud.commoditySwaps.patch(f.id!, { name: f.name.trim(), ...tradeFromForm(f) }, { changeReason: reason })));
  },
  async remove(f) {
    unwrapResult(await crud.commoditySwaps.delete(f.id!));
  },
  restore: async id => unwrapResult(await crud.commoditySwaps.restore(id)),
  findDeleted: id => deletedFromVersions(COMMODITY_SWAPS_PATH)(id),
  validate: f => (f.name.trim() ? (swapProblems(f)[0] ?? null) : 'Enter a name.'),
  comparable: f => ({ name: f.name.trim(), ...tradeFromForm(f) }),
};

export default function CommoditySwapEditor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const editor = useEntityEditor(commoditySwapAdapter, id);
  const [lastRun, setLastRun] = useState<{ requestId?: string; pricedAt: Date | null }>({ pricedAt: null });

  // "Duplicate": a new swap opened as a copy of a saved one (`/new?from=<id>`).
  const from = editor.isNew ? searchParams.get('from') : null;
  const copied = useRef<string | null>(null);
  const { setDraft } = editor;
  useEffect(() => {
    if (!from || !editor.draft || copied.current === from) return;
    copied.current = from;
    void commoditySwapAdapter.load(from).then(source => {
      if (source) setDraft(commoditySwapAdapter.prepareCopy!(source, source.name ? `${source.name} (copy)` : ''));
    });
  }, [from, editor.draft, setDraft]);

  const savedId = editor.saved ? commoditySwapAdapter.getId(editor.saved) : undefined;
  return (
    <EntityEditorShell<CommoditySwapForm>
      editor={editor}
      listLabel="Commodity swaps"
      kindLabel="Commodity swap"
      subtitle="Fixed, futures-average or spot-average commodity swap"
      width="full"
      history={{ entityPath: COMMODITY_SWAPS_PATH, restoreKeys: ['name', 'leg1', 'leg2', 'common_pricing'] }}
      namePlaceholder="Swap name…"
      trade={{
        onDuplicate: savedId ? () => navigate(`/products/commodity-swaps/new?from=${encodeURIComponent(savedId)}`) : undefined,
        onDownload: editor.draft ? () => downloadJson(slugFileName(editor.draft!.name || 'commodity-swap'), [{ name: editor.draft!.name, ...tradeFromForm(editor.draft!) }]) : undefined,
        requestId: lastRun.requestId,
        pricedAt: lastRun.pricedAt,
      }}
    >
      {draft => (
        <SwapBody form={draft} onChange={editor.setDraft} saved={!!editor.saved && !editor.dirty} edited={editor.dirty && !!editor.saved} onRun={setLastRun} />
      )}
    </EntityEditorShell>
  );
}

function SwapBody({
  form,
  onChange,
  saved,
  edited,
  onRun,
}: {
  form: CommoditySwapForm;
  onChange: (update: (f: CommoditySwapForm) => CommoditySwapForm) => void;
  saved: boolean;
  edited: boolean;
  /** The last price run (the title bar's request id, trace and "Priced" chip). */
  onRun: (run: { requestId?: string; pricedAt: Date | null }) => void;
}) {
  const tradeAsOf = useTradeAsOf();
  // A chosen market snapshot fixes the As-Of to its date.
  const snap = tradeAsOf.snap;
  const asOfDate = tradeAsOf.asOf;
  const setAsOfDate = tradeAsOf.setAsOf;
  const rateCurves = useRateCurves();
  const [commodityCurves, setCommodityCurves] = useState<CommodityCurveResponse[]>([]);
  const [spotPrices, setSpotPrices] = useState<SpotPriceResponse[]>([]);
  useEffect(() => {
    void listAll<CommodityCurveResponse>(crud.commodityCurves as never).then(setCommodityCurves).catch(() => undefined);
    void listAll<SpotPriceResponse>(crud.commoditySpotPrices as never).then(setSpotPrices).catch(() => undefined);
  }, []);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorInfo, setErrorInfo] = useState<PricingErrorInfo | undefined>();
  const [response, setResponse] = useState<CommoditySwapPriceResponse | null>(null);
  const [refusal, setRefusal] = useState<SwapRefusal | null>(null);
  const [durationMs, setDurationMs] = useState<number | undefined>();
  const [requestId, setRequestId] = useState<string | undefined>();
  const [pricedAt, setPricedAt] = useState<Date | null>(null);
  const [pricedRequest, setPricedRequest] = useState<CommoditySwapPriceRequest | null>(null);
  const [flowLeg, setFlowLeg] = useState<0 | 1>(0);
  const [observations, setObservations] = useState<Map<string, CommodityObservation[]>>(new Map());
  const [obsLoading, setObsLoading] = useState<string | null>(null);
  const [obsError, setObsError] = useState<string | null>(null);
  const lastRequest = useRef<CommoditySwapPriceRequest | null>(null);

  const setLeg = (i: 0 | 1) => (update: (l: LegForm) => LegForm) =>
    onChange(f => {
      const legs = [...f.legs] as [LegForm, LegForm];
      legs[i] = update(legs[i]);
      return { ...f, legs };
    });

  // The price currency: the floating source of either leg.
  const ccy = useMemo(() => {
    for (const leg of form.legs) {
      const c = priceCurrency(leg, commodityCurves, spotPrices);
      if (c.currency) return c;
    }
    return {} as { currency?: string; unit?: string | null };
  }, [form.legs, commodityCurves, spotPrices]);
  const discountCurrency = rateCurves.find(c => c.id === form.legs[0].discountCurveId)?.currency || rateCurves.find(c => c.id === form.legs[1].discountCurveId)?.currency;
  const resultCurrency = discountCurrency || ccy.currency || '';

  const problems = swapProblems(form);

  const handlePrice = useCallback(async () => {
    if (problems.length > 0) {
      setError(problems.join(' '));
      return;
    }
    const request = snap.withSnapshot(priceRequest(form, saved, asOfDate));
    lastRequest.current = request;
    setLoading(true);
    setError(null);
    setErrorInfo(undefined);
    setRefusal(null);
    setResponse(null);
    setObservations(new Map());
    setObsError(null);
    const res = await priceCommoditySwap(request);
    setDurationMs(res.duration_ms);
    setRequestId(res.requestId);
    const at = res.ok ? new Date() : null;
    setPricedAt(at);
    setPricedRequest(res.ok ? request : null);
    onRun({ requestId: res.requestId, pricedAt: at });
    if (res.ok) {
      setResponse(res.data);
    } else {
      const r = readSwapRefusal(res.envelope);
      setRefusal(r);
      setError(r ? swapRefusalLead(r) : res.envelope.error);
      setErrorInfo(mapEnvelopeToErrorInfo(res.envelope.code, res.httpStatus, res.envelope));
    }
    setLoading(false);
  }, [form, saved, asOfDate, problems, snap.withSnapshot, onRun]);

  const loadObservations = useCallback(
    async (key: string) => {
      if (!lastRequest.current) return;
      setObsLoading(key);
      setObsError(null);
      const res = await priceCommoditySwap({ ...lastRequest.current, include_observations: true });
      setObsLoading(null);
      if (!res.ok) {
        setObsError(res.envelope.error);
        return;
      }
      const map = new Map<string, CommodityObservation[]>();
      res.data.result.legs.forEach((leg, li) => (leg.flows ?? []).forEach((f, fi) => map.set(`${li}:${fi}`, f.observations ?? [])));
      setObservations(map);
    },
    [],
  );

  const dated: DatedEntity[] = useMemo(() => {
    const out: DatedEntity[] = [];
    for (const leg of form.legs) {
      if (leg.priceKind === 'futures') {
        const c = commodityCurves.find(x => x.id === leg.curveId);
        if (c) out.push({ kind: 'commodity curve', name: c.name, date: c.as_of_date, exactDate: true });
      }
      if (leg.priceKind === 'spot') {
        const s = spotPrices.find(x => x.id === leg.spotId);
        if (s) out.push({ kind: 'spot price', name: s.name, date: s.as_of_date, exactDate: true });
      }
      const d = curveEntity(rateCurves.find(c => c.id === leg.discountCurveId));
      if (d) out.push(d);
    }
    return out;
  }, [form.legs, commodityCurves, spotPrices, rateCurves]);

  const preflight = usePricingPreflight({ asOf: asOfDate, entities: dated, onSetAsOf: setAsOfDate, price: handlePrice });

  // Commodity curves and spot prices price only on their own date: when every
  // source of this swap is dated the same day, the As-Of follows it (once per
  // set of sources; the user can still change it, the pre-flight then holds).
  const sourceDates = useMemo(() => [...new Set(dated.filter(e => e.exactDate && e.date).map(e => e.date as string))], [dated]);
  const followedFor = useRef<string | null>(null);
  const [asOfNote, setAsOfNote] = useState<string | null>(null);
  useEffect(() => {
    if (sourceDates.length !== 1 || snap.locked) return;
    const key = dated.filter(e => e.exactDate).map(e => `${e.kind}:${e.name}`).join('|');
    if (followedFor.current === key) return;
    followedFor.current = key;
    if (sourceDates[0] !== asOfDate) {
      setAsOfDate(sourceDates[0]);
      setAsOfNote(`As-Of set to ${sourceDates[0]}, the date of this swap's commodity prices (they price only on their own date).`);
    }
  }, [sourceDates, dated, asOfDate, setAsOfDate, snap.locked]);

  const result = response?.result;
  const quoteDeltas = useMemo(() => quoteDeltasOf(response), [response]);
  const legNote = (i: 0 | 1): LegNote | null =>
    refusal && refusal.leg === i + 1 ? { lead: swapRefusalLead(refusal), engineMessage: refusal.message, part: refusal.legPart, periodRow: refusal.periodRow, field: refusal.legField } : null;
  const cp = commonPricingAvailability(form);
  const metrics = result
    ? [
        ...(result.fair_fixed_price !== null && result.fair_fixed_price !== undefined
          ? [{ label: 'Fair fixed price', value: `${result.fair_fixed_price.toFixed(6)}${ccy.currency ? ` ${ccy.currency}${ccy.unit ? `/${ccy.unit}` : ''}` : ''}`, testId: 'result-fair-fixed' }]
          : []),
        ...(result.fair_spread !== null && result.fair_spread !== undefined
          ? [{ label: 'Fair spread', value: `${result.fair_spread.toFixed(6)}${ccy.currency ? ` ${ccy.currency}${ccy.unit ? `/${ccy.unit}` : ''}` : ''}`, testId: 'result-fair-spread' }]
          : []),
        ...result.legs.map((l, i) => ({ label: `Leg ${i + 1} NPV (${form.legs[i]?.payReceive.toLowerCase() ?? ''})`, value: formatAmount(l.npv, resultCurrency), testId: `result-leg${i + 1}-npv` })),
      ]
    : [];

  return (
    <TradeLayout
      inputs={
        <>
          <PricingContextCard
            asOf={tradeAsOf}
            preflight={preflight.panel}
            note={asOfNote ?? 'Commodity curves and spot prices price only on their own date.'}
          >
            {([0, 1] as const).map(i => (
              <LegMarketFields
                key={i}
                index={i}
                leg={form.legs[i]}
                onChange={setLeg(i)}
                commodityCurves={commodityCurves}
                spotPrices={spotPrices}
                rateCurves={rateCurves}
                currency={ccy.currency}
                asOf={asOfDate}
              />
            ))}
          </PricingContextCard>
          <TradeSection title="Swap">
            <label className={`flex items-start gap-2 text-sm ${cp.available ? 'text-fg-secondary' : 'text-fg-muted'}`} title={cp.reason}>
              <input
                type="checkbox"
                className="mt-0.5"
                checked={form.commonPricing && cp.available}
                disabled={!cp.available}
                onChange={e => onChange(f => ({ ...f, commonPricing: e.target.checked }))}
                data-testid="cs-common-pricing"
              />
              <span>
                Common pricing
                <span className="block text-xs text-fg-muted" data-testid="cs-common-pricing-note">
                  {cp.available
                    ? 'Both floating legs price only on the days both price (each one’s calendar and holidays).'
                    : `Not available: ${cp.reason}`}
                </span>
              </span>
            </label>
            {refusal?.commonPricing && !refusal.leg ? (
              <p role="alert" className="text-xs text-error" data-testid="cs-common-pricing-refusal">
                {swapRefusalLead(refusal)}
              </p>
            ) : null}
          </TradeSection>
          <div className="grid gap-4 lg:grid-cols-2">
            {([0, 1] as const).map(i => (
              <LegEditor
                key={i}
                index={i}
                leg={form.legs[i]}
                onChange={setLeg(i)}
                onDirection={p => onChange(f => setDirection(f, i, p))}
                currency={ccy.currency}
                unit={ccy.unit}
                note={legNote(i)}
              />
            ))}
          </div>
          <PriceBar
            onPrice={preflight.requestPrice}
            loading={loading}
            blockers={problems}
            heldReason={preflight.heldReason}
            unsavedEdits={edited}
            durationMs={durationMs}
            requestId={requestId}
            pricedAt={pricedAt}
            lastRequest={pricedRequest}
            requestFileName={`commodity-swap-request-${asOfDate}`}
          />
        </>
      }
      results={
        <ProductResult
          loading={loading}
          error={error}
          errorInfo={errorInfo}
          durationMs={durationMs}
          snapshot={snap.pricedSnapshot}
          hasResult={!!result}
          emptyHint="Set both legs and click Price."
          npv={formatAmount(result?.npv, resultCurrency)}
          npvNote={`Both legs from your side (${form.legs.map((l, i) => `leg ${i + 1} ${l.payReceive.toLowerCase()}s`).join(', ')}); positive is in your favour.`}
          metrics={metrics}
          details={response ? <CurvesUsed response={response} /> : undefined}
        />
      }
      detail={
        result ? (
          <>
            <FlowsCard
              fileName="commodity-swap-flows"
              legs={result.legs.map((l, i) => ({ key: String(i), label: `Leg ${i + 1}`, flows: (l.flows ?? []) as unknown as Array<Record<string, unknown>> }))}
              activeKey={String(flowLeg)}
              onActiveKey={k => setFlowLeg(Number(k) as 0 | 1)}
              renderTable={(_leg, i) => (
                <FlowsTable
                  flows={result.legs[i]?.flows ?? []}
                  legIndex={i}
                  observations={observations}
                  onExpand={key => void loadObservations(key)}
                  loadingKey={obsLoading}
                  obsError={obsError}
                />
              )}
            />
            {response ? (
              <TradeSection title="Curves built for this price" description="Each curve and spot price read by the legs, built from its quotes in the same engine call.">
                <CurveBuildCardsView response={response} />
              </TradeSection>
            ) : null}
            <div className="grid gap-4 lg:grid-cols-2">
              <TradeSection title="Deltas" description="NPV change for a unit change of each price read (futures month or spot date).">
                <DeltasChart deltas={result.deltas ?? []} revision={`deltas-${form.id ?? 'draft'}`} />
              </TradeSection>
              {quoteDeltas.length ? (
                <TradeSection title="Quote deltas" description="NPV change for a unit change of each input quote of the built curves: futures prices, basis quotes and average quotes.">
                  <QuoteDeltasCharts deltas={quoteDeltas} revision={`quote-deltas-${form.id ?? 'draft'}`} />
                </TradeSection>
              ) : null}
            </div>
          </>
        ) : null
      }
    />
  );
}
