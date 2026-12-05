// FX forward: buy or sell an amount of the base currency for the quote
// currency at a contract rate on a delivery date, priced on one discount
// curve per currency and an FX spot. A saved forward without unsaved edits is
// priced by id; otherwise the form is sent inline (curves and a saved spot by
// id, an inline spot as a typed rate or a market-data series).
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { EntityEditorShell, deletedFromVersions, useEntityEditor, type EntityAdapter } from '../../../components/entity';
import CurveSetSelector from '../../../components/products/CurveSetSelector';
import { usePricingPreflight } from '../../../components/products/PricingDateCheck';
import ProductResult from '../../../components/products/ProductResult';
import { formatAmount, formatNumber } from '../../../components/products/productFormat';
import {
  DatedSelect,
  Field,
  FieldGrid,
  FieldNote,
  FullRow,
  NotionalField,
  OptionSelect,
  PriceBar,
  PricingContextCard,
  SubHeading,
  TradeLayout,
  TradeSection,
  inputClass,
  usePriceRun,
  useTradeAsOf,
} from '../../../components/products/frame';
import NumberField from '../../../components/ui/NumberField';
import { useMdQuoteOptions } from '../../../hooks/useMdQuoteOptions';
import { unwrapResult } from '../../../lib/api/apiError';
import { mapEnvelopeToErrorInfo } from '../../../lib/api/errorEnvelope';
import { FX_FORWARDS_PATH, fxForwards, fxSpots, priceFxForward, type FxForwardResult, type FxSpotResponse } from '../../../lib/api/fxForwards';
import { getAsOfDate } from '../../../lib/asOfDate';
import { curveEntity } from '../../../lib/dateCoherence';
import { downloadJson, slugFileName } from '../../../lib/download';
import { ensureCurvesLoaded, getCurveById } from '../../../lib/storage/curves';
import { BUSINESS_DAY_CONVENTIONS, CALENDARS, CURRENCIES, type Curve } from '../../../lib/types';
import { listAll } from '../../market-data/commodities/adapters';
import {
  blankFxForward,
  ecbSpotSeries,
  formFromRow,
  fxForwardProblems,
  priceRequestOf,
  savedRequestOf,
  type FxDirection,
  type FxForwardForm,
} from './fxForwardForm';

export const fxForwardAdapter: EntityAdapter<FxForwardForm> = {
  thing: 'FX forward',
  listPath: '/products/fx-forwards',
  editorPath: id => `/products/fx-forwards/${id}`,
  getId: f => f.id,
  getName: f => f.name,
  setName: (f, name) => ({ ...f, name }),
  async load(id) {
    const res = await fxForwards.get(id);
    if (!res.ok && res.httpStatus === 404) return null;
    return formFromRow(unwrapResult(res) as never, getAsOfDate());
  },
  blank: () => blankFxForward(getAsOfDate()),
  prepareCopy: (f, name) => ({ ...f, id: undefined, name }),
  async create(f, { reason }) {
    const row = unwrapResult(await fxForwards.create({ name: f.name.trim(), request: savedRequestOf(f) }, { changeReason: reason }));
    return formFromRow(row as never, getAsOfDate());
  },
  async update(f, _saved, { reason }) {
    const row = unwrapResult(await fxForwards.patch(f.id!, { name: f.name.trim(), request: savedRequestOf(f) }, { changeReason: reason }));
    return formFromRow(row as never, getAsOfDate());
  },
  async remove(f) {
    unwrapResult(await fxForwards.delete(f.id!));
  },
  restore: async id => unwrapResult(await fxForwards.restore(id)),
  findDeleted: id => deletedFromVersions(FX_FORWARDS_PATH)(id),
  validate: f => (f.name.trim() ? (fxForwardProblems(f)[0] ?? null) : 'Enter a name.'),
  comparable: f => ({ name: f.name.trim(), ...savedRequestOf(f) }),
};

export default function FxForwardEditor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const editor = useEntityEditor(fxForwardAdapter, id);
  const [lastRun, setLastRun] = useState<{ requestId?: string; pricedAt: Date | null }>({ pricedAt: null });

  // "Duplicate": a new forward opened as a copy of a saved one (`/new?from=<id>`).
  const from = editor.isNew ? searchParams.get('from') : null;
  const copied = useRef<string | null>(null);
  const { setDraft } = editor;
  useEffect(() => {
    if (!from || !editor.draft || copied.current === from) return;
    copied.current = from;
    void fxForwardAdapter.load(from).then(source => {
      if (source) setDraft(fxForwardAdapter.prepareCopy!(source, source.name ? `${source.name} (copy)` : ''));
    });
  }, [from, editor.draft, setDraft]);

  const savedId = editor.saved?.id;
  return (
    <EntityEditorShell<FxForwardForm>
      editor={editor}
      listLabel="FX forwards"
      kindLabel="FX forward"
      subtitle="Outright FX forward on one discount curve per currency and an FX spot"
      width="full"
      history={{ entityPath: FX_FORWARDS_PATH, restoreKeys: ['name', 'request'] }}
      namePlaceholder="Forward name…"
      trade={{
        onDuplicate: savedId ? () => navigate(`/products/fx-forwards/new?from=${encodeURIComponent(savedId)}`) : undefined,
        onDownload: editor.draft ? () => downloadJson(slugFileName(editor.draft!.name || 'fx-forward'), [{ name: editor.draft!.name, request: savedRequestOf(editor.draft!) }]) : undefined,
        requestId: lastRun.requestId,
        pricedAt: lastRun.pricedAt,
      }}
    >
      {draft => <FxForwardBody form={draft} onChange={editor.setDraft} saved={!!editor.saved && !editor.dirty} edited={editor.dirty && !!editor.saved} onRun={setLastRun} />}
    </EntityEditorShell>
  );
}

function FxForwardBody({
  form,
  onChange,
  saved,
  edited,
  onRun,
}: {
  form: FxForwardForm;
  onChange: (update: (f: FxForwardForm) => FxForwardForm) => void;
  saved: boolean;
  edited: boolean;
  onRun: (run: { requestId?: string; pricedAt: Date | null }) => void;
}) {
  const tradeAsOf = useTradeAsOf();
  const snap = tradeAsOf.snap;
  const asOf = tradeAsOf.asOf;
  const run = usePriceRun<FxForwardResult>();
  const set = <K extends keyof FxForwardForm>(key: K, value: FxForwardForm[K]) => onChange(f => ({ ...f, [key]: value }));
  const setSpot = (patch: Partial<FxForwardForm['inlineSpot']>) => onChange(f => ({ ...f, inlineSpot: { ...f.inlineSpot, ...patch } }));

  const [spots, setSpots] = useState<FxSpotResponse[]>([]);
  useEffect(() => {
    void listAll<FxSpotResponse>(fxSpots as never).then(setSpots).catch(() => undefined);
  }, []);
  const { quotes } = useMdQuoteOptions();
  const fxQuotes = quotes.filter(q => q.id.includes('.FX.'));

  const [baseCurve, setBaseCurve] = useState<Curve | null>(null);
  const [quoteCurve, setQuoteCurve] = useState<Curve | null>(null);
  useEffect(() => {
    void ensureCurvesLoaded().then(() => {
      setBaseCurve(form.baseCurveId ? getCurveById(form.baseCurveId) : null);
      setQuoteCurve(form.quoteCurveId ? getCurveById(form.quoteCurveId) : null);
    });
  }, [form.baseCurveId, form.quoteCurveId]);

  const problems = fxForwardProblems(form);

  const handlePrice = useCallback(async () => {
    if (problems.length > 0) {
      run.fail(problems.join(' '));
      return;
    }
    run.start();
    const request = snap.withSnapshot(priceRequestOf(form, saved, asOf));
    const res = await priceFxForward(request);
    const pricedAt = res.ok ? new Date() : null;
    onRun({ requestId: res.requestId, pricedAt });
    run.finish({
      request,
      durationMs: res.duration_ms,
      requestId: res.requestId,
      result: res.ok ? res.data.result : null,
      error: res.ok ? null : res.envelope.error,
      errorInfo: res.ok ? undefined : mapEnvelopeToErrorInfo(res.envelope.code, res.httpStatus, res.envelope),
    });
  }, [problems, run, snap, form, saved, asOf, onRun]);

  const preflight = usePricingPreflight({
    asOf,
    entities: [curveEntity(baseCurve), curveEntity(quoteCurve)],
    onSetAsOf: tradeAsOf.setAsOf,
    price: handlePrice,
  });

  const result = run.result;
  const pair = `${form.baseCurrency}${form.quoteCurrency}`;
  const curveWarn = (curve: Curve | null, ccy: string) =>
    curve?.currency && curve.currency !== ccy ? <FieldNote tone="warn">This curve is in {curve.currency}, not {ccy}.</FieldNote> : null;
  const selectedQuote = fxQuotes.find(q => q.id === form.inlineSpot.quoteId);

  return (
    <TradeLayout
      inputs={
        <>
          <PricingContextCard asOf={tradeAsOf} preflight={preflight.panel}>
            <Field label={`${form.baseCurrency || 'Base'} discount curve`}>
              <CurveSetSelector asOf={asOf} label="" curveRole="discount" curveSetId="" curveId={form.baseCurveId} onChangeCurveSet={() => undefined} onChangeCurve={(cid, c) => { set('baseCurveId', cid); setBaseCurve(c); }} />
              {curveWarn(baseCurve, form.baseCurrency)}
            </Field>
            <Field label={`${form.quoteCurrency || 'Quote'} discount curve`}>
              <CurveSetSelector asOf={asOf} label="" curveRole="discount" curveSetId="" curveId={form.quoteCurveId} onChangeCurveSet={() => undefined} onChangeCurve={(cid, c) => { set('quoteCurveId', cid); setQuoteCurve(c); }} />
              {curveWarn(quoteCurve, form.quoteCurrency)}
            </Field>
            <Field label="FX spot" htmlFor="fx-spot-source">
              <OptionSelect
                id="fx-spot-source"
                value={form.spotSource}
                options={['inline', 'saved']}
                labels={{ inline: 'Inline spot (below)', saved: 'Saved FX spot' }}
                onChange={v => set('spotSource', v as FxForwardForm['spotSource'])}
              />
            </Field>
            {form.spotSource === 'saved' ? (
              <Field label="Saved FX spot" htmlFor="fx-spot-saved" hint={spots.length === 0 ? 'No FX spot saved yet: use an inline spot.' : undefined}>
                <DatedSelect
                  id="fx-spot-saved"
                  value={form.fxSpotId}
                  onChange={v => set('fxSpotId', v)}
                  placeholder="Select an FX spot…"
                  options={spots.map(s => ({ id: s.id, label: `${s.name} · ${s.base_currency}${s.quote_currency}` }))}
                />
              </Field>
            ) : (
              <FullRow>
                <div className="rounded-lg border border-line bg-surface p-4" data-testid="fx-inline-spot">
                  <SubHeading>Inline {pair} spot</SubHeading>
                  <FieldGrid>
                    <Field label="Spot rate from" htmlFor="fx-spot-mode">
                      <OptionSelect
                        id="fx-spot-mode"
                        value={form.inlineSpot.mode}
                        options={['quote', 'rate']}
                        labels={{ quote: 'A market-data series', rate: 'A typed rate' }}
                        onChange={v => setSpot({ mode: v as 'quote' | 'rate' })}
                      />
                    </Field>
                    {form.inlineSpot.mode === 'quote' ? (
                      <Field
                        label="Series"
                        htmlFor="fx-spot-quote"
                        hint={selectedQuote?.value != null ? `${selectedQuote.value} on ${selectedQuote.resolvedAsOf} (read at the As-Of when priced)` : 'Read at the As-Of when priced.'}
                      >
                        <select id="fx-spot-quote" value={form.inlineSpot.quoteId} onChange={e => setSpot({ quoteId: e.target.value })} className={inputClass}>
                          <option value="">Select a series…</option>
                          {form.inlineSpot.quoteId && !fxQuotes.some(q => q.id === form.inlineSpot.quoteId) ? <option value={form.inlineSpot.quoteId}>{form.inlineSpot.quoteId}</option> : null}
                          {fxQuotes.map(q => (
                            <option key={q.id} value={q.id}>
                              {q.id}
                            </option>
                          ))}
                        </select>
                      </Field>
                    ) : (
                      <Field label={`Spot rate (${form.quoteCurrency} per ${form.baseCurrency})`} htmlFor="fx-spot-rate">
                        <NumberField id="fx-spot-rate" value={form.inlineSpot.rate} onChange={v => setSpot({ rate: v })} min={0} />
                      </Field>
                    )}
                    <Field label="Spot days" htmlFor="fx-spot-days">
                      <NumberField id="fx-spot-days" integer value={form.inlineSpot.spotDays} onChange={v => setSpot({ spotDays: v ?? 2 })} min={0} />
                    </Field>
                    <Field label="Settlement calendars" htmlFor="fx-spot-cal-1">
                      <div className="grid grid-cols-2 gap-2">
                        {[0, 1].map(i => (
                          <select
                            key={i}
                            id={`fx-spot-cal-${i + 1}`}
                            aria-label={`Settlement calendar ${i + 1}`}
                            value={form.inlineSpot.calendars[i] ?? ''}
                            onChange={e => {
                              const next = [...form.inlineSpot.calendars];
                              next[i] = e.target.value;
                              setSpot({ calendars: next.filter(Boolean) });
                            }}
                            className={inputClass}
                          >
                            <option value="">{i === 0 ? 'Choose…' : 'None'}</option>
                            {CALENDARS.map(c => (
                              <option key={c} value={c}>
                                {c}
                              </option>
                            ))}
                          </select>
                        ))}
                      </div>
                    </Field>
                    <Field label="Date adjustment" htmlFor="fx-spot-bdc">
                      <OptionSelect id="fx-spot-bdc" value={form.inlineSpot.convention} options={BUSINESS_DAY_CONVENTIONS} onChange={v => setSpot({ convention: v })} />
                    </Field>
                  </FieldGrid>
                </div>
              </FullRow>
            )}
          </PricingContextCard>

          <TradeSection title="Trade terms">
            <FieldGrid>
              <Field label="Base currency" htmlFor="fx-base">
                <OptionSelect
                  id="fx-base"
                  value={form.baseCurrency}
                  options={CURRENCIES}
                  onChange={v =>
                    onChange(f => ({
                      ...f,
                      baseCurrency: v,
                      inlineSpot: f.inlineSpot.mode === 'quote' ? { ...f.inlineSpot, quoteId: ecbSpotSeries(v, f.quoteCurrency) || f.inlineSpot.quoteId } : f.inlineSpot,
                    }))
                  }
                />
              </Field>
              <Field label="Quote currency" htmlFor="fx-quote">
                <OptionSelect
                  id="fx-quote"
                  value={form.quoteCurrency}
                  options={CURRENCIES}
                  onChange={v =>
                    onChange(f => ({
                      ...f,
                      quoteCurrency: v,
                      reportingCurrency: f.reportingCurrency === f.quoteCurrency ? v : f.reportingCurrency,
                      inlineSpot: f.inlineSpot.mode === 'quote' ? { ...f.inlineSpot, quoteId: ecbSpotSeries(f.baseCurrency, v) || f.inlineSpot.quoteId } : f.inlineSpot,
                    }))
                  }
                />
              </Field>
              <Field label="Direction" htmlFor="fx-direction">
                <OptionSelect
                  id="fx-direction"
                  value={form.direction}
                  options={['BuyBase', 'SellBase']}
                  labels={{ BuyBase: `Buy ${form.baseCurrency}, sell ${form.quoteCurrency}`, SellBase: `Sell ${form.baseCurrency}, buy ${form.quoteCurrency}` }}
                  onChange={v => set('direction', v as FxDirection)}
                />
              </Field>
              <NotionalField id="fx-notional" label="Base notional" currency={form.baseCurrency} value={form.baseNotional} onChange={v => set('baseNotional', v)} />
              <Field label={`Forward rate (${form.quoteCurrency} per ${form.baseCurrency})`} htmlFor="fx-rate">
                <NumberField id="fx-rate" value={form.forwardRate} onChange={v => set('forwardRate', v)} min={0} />
              </Field>
              <Field label="Maturity date" htmlFor="fx-maturity" hint="Adjusted on the spot's calendars and convention.">
                <input id="fx-maturity" type="date" value={form.maturityDate} onChange={e => set('maturityDate', e.target.value)} className={inputClass} />
              </Field>
              <Field label="Reporting currency" htmlFor="fx-reporting">
                <OptionSelect id="fx-reporting" value={form.reportingCurrency} options={[form.baseCurrency, form.quoteCurrency]} onChange={v => set('reportingCurrency', v)} />
              </Field>
            </FieldGrid>
          </TradeSection>

          <PriceBar
            onPrice={preflight.requestPrice}
            loading={run.loading}
            blockers={problems}
            heldReason={preflight.heldReason}
            unsavedEdits={edited}
            durationMs={run.durationMs}
            requestId={run.requestId}
            pricedAt={run.pricedAt}
            lastRequest={run.request}
            requestFileName={`fx-forward-request-${asOf}`}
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
          emptyHint="Set the forward and its market, then click Price."
          npv={formatAmount(result?.npv, result?.reporting_currency)}
          npvNote={`Value to the side that ${form.direction === 'BuyBase' ? `buys ${form.baseCurrency}` : `sells ${form.baseCurrency}`}, in ${result?.reporting_currency ?? form.reportingCurrency}; positive is in your favour.`}
          metrics={
            result
              ? [
                  { label: `Fair forward rate (${form.quoteCurrency} per ${form.baseCurrency})`, value: formatNumber(result.fair_forward_rate, 6), testId: 'result-fair-forward' },
                  { label: 'Forward points', value: formatNumber(result.forward_points, 6) },
                  { label: 'FX spot used', value: formatNumber(result.fx_spot_used, 6) },
                  { label: `${form.baseCurrency} leg PV`, value: formatAmount(result.base_leg_pv, form.baseCurrency) },
                  { label: `${form.quoteCurrency} leg PV`, value: formatAmount(result.quote_leg_pv, form.quoteCurrency) },
                  { label: 'Spot date / maturity', value: `${result.spot_date ?? '—'} / ${result.maturity_date ?? '—'}` },
                ]
              : []
          }
        />
      }
    />
  );
}
