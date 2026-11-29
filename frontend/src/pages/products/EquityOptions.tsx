import { useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import CurveSetSelector from '../../components/products/CurveSetSelector';
import { usePricingPreflight } from '../../components/products/PricingDateCheck';
import { curveEntity, curveSetEntity, volSurfaceEntity, withDate, partitionByDate } from '../../lib/dateCoherence';
import { getSavedCurveSets } from '../../lib/storage/curveSets';
import ProductResult from '../../components/products/ProductResult';
import { formatAmount, formatNumber, formatPercent } from '../../components/products/productFormat';
import type { Curve } from '../../lib/types';
import { priceEquityOption } from '../../lib/api/equityOptionPricingService';
import { curveBodyForApi, normalizeCurveForApi } from '../../lib/api-normalizers';
import { getVolSurfaces, VolSurfaceSpec } from '../../lib/storage/volSurfaces';
import { EquityOptionRequest, deriveEquityOptionName, equityOptionStore } from '../../lib/storage/equityOptions';
import { buildSourceRefs } from '../../lib/storage/sourceRefs';
import type { StoredEntry } from '../../lib/storage/wrappedStore';
import NumberField from '../../components/ui/NumberField';
import ProductEditorShell from '../../components/products/ProductEditorShell';
import { ProductInputError, useProductEditor, type ProductSavePayload } from '../../components/products/useProductEditor';
import { isUuid, marketSelectionOf, pricedString, savedCurve } from '../../components/products/marketRefs';
import { businessIdOf, rowIdOf } from '../../components/products/entityIds';
import { addYears, nextWeekday } from '../../components/products/tradeDefaults';
import { entityUi } from '../../components/ui/entityUi';
import {
  Field,
  FieldGrid,
  OptionSelect,
  PriceBar,
  PricingContextCard,
  ReadOnlyValue,
  TradeLayout,
  TradeSection,
  inputClass,
  usePriceRun,
  useTradeAsOf,
} from '../../components/products/frame';
import { listSavedEquitySurfaces } from '../market-data/vol-workbench/equity/equityVolApi';
import type { SavedEquitySurface } from '../market-data/vol-workbench/equity/types';

/** Vol select value of a saved equity surface in the engine's shape (priced by id). */
const CALIBRATED_PREFIX = 'saved:';

type OptionStructure = 'Vanilla' | 'Barrier' | 'Digital' | 'Asian' | 'Lookback' | 'Basket';

interface TradeState {
  tradeId: string;
  baseStructure: OptionStructure;
  optionType: 'Call' | 'Put';
  exerciseType: 'European';
  expiryDate: string;
  strike: number;
  quantity: number;
  multiplier: number;
  settlementType: 'Physical' | 'Cash';
  underlyingId: string;
  spot: number;
  useSpotQuote: boolean;
  spotQuoteId: string;
  currency: string;
  features: {
    barrierFeature?: any;
    digitalFeature?: any;
    asianFeature?: any;
    lookbackFeature?: any;
    basketFeature?: any;
  };
  pricerOverride?: {
    engineType: 'Auto' | 'AnalyticBSM' | 'FD' | 'Binomial' | 'MC-LSM';
    timeSteps?: number;
    gridPoints?: number;
    samples?: number;
    seed?: number;
  };
}

export default function EquityOptions() {
  const { id } = useParams();
  // Deep link from the Vol Workbench equity area: price on a saved calibrated
  // surface (`vol_surface` = its row id) with the market it was fitted on.
  const [searchParams] = useSearchParams();
  const linkVolSurface = searchParams.get('vol_surface');
  const ui = entityUi.equityOption;
  // A deep link from the Vol Workbench may pin the As-Of of the surface
  // (the trade then has its own date instead of following the workspace).
  const tradeAsOf = useTradeAsOf(searchParams.get('as_of'));
  // A chosen market snapshot fixes the As-Of to its date.
  const snap = tradeAsOf.snap;
  const asOfDate = tradeAsOf.asOf;
  const defaultExpiry = nextWeekday(addYears(asOfDate, 1));

  const [curveSetId, setCurveSetId] = useState('');
  const [discountCurveId, setDiscountCurveId] = useState(searchParams.get('discount_curve') || '');
  const [discountCurve, setDiscountCurve] = useState<Curve | null>(null);
  const [dividendCurveId, setDividendCurveId] = useState(searchParams.get('dividend_curve') || '');
  const [dividendCurve, setDividendCurve] = useState<Curve | null>(null);

  const [volSurfaces, setVolSurfaces] = useState<VolSurfaceSpec[]>([]);
  const [volId, setVolId] = useState(linkVolSurface ? `${CALIBRATED_PREFIX}${linkVolSurface}` : '');
  const [calibratedSurfaces, setCalibratedSurfaces] = useState<SavedEquitySurface[]>([]);

  const [trade, setTrade] = useState<TradeState>({
    tradeId: '',
    baseStructure: 'Vanilla',
    optionType: 'Call',
    exerciseType: 'European',
    expiryDate: defaultExpiry,
    strike: 100,
    quantity: 1,
    multiplier: 1,
    settlementType: 'Cash',
    underlyingId: searchParams.get('underlying') || 'EQUITY_A',
    spot: Number(searchParams.get('spot')) > 0 ? Number(searchParams.get('spot')) : 100,
    useSpotQuote: false,
    spotQuoteId: '',
    currency: 'USD',
    features: {},
    pricerOverride: { engineType: 'Auto' },
  });

  const run = usePriceRun<any>();
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});

  // Saved equity surfaces in the engine's shape (SVI / eSSVI / calibrated
  // grid): priced by id, the orchestrator sends the stored payload as is.
  useEffect(() => {
    let cancelled = false;
    void listSavedEquitySurfaces()
      .then((list) => {
        if (!cancelled) setCalibratedSurfaces(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const surfaces = getVolSurfaces().filter((v: any) => v.payload_type === 'BlackVolSpec');
    setVolSurfaces(surfaces);
    if (surfaces.length > 0 && !volId) setVolId(surfaces[0].id);
  }, [volId]);

  // Put a saved option into the form: terms from the record, the market
  // (curves, surface) from what the trade prices on.
  const hydrate = async (entry: StoredEntry<EquityOptionRequest>, priced: Record<string, unknown> | null) => {
        const saved = entry.request;
        const req: any = saved;
        const pricing = req?.pricing || {};
        const row = req?.options?.[0] || {};
        const sel = await marketSelectionOf(entry.sourceRefs, priced, ['discount', 'dividend']);
        const disc = savedCurve(sel.curves.discount);
        const div = savedCurve(sel.curves.dividend);
        setCurveSetId(sel.curveSetId);
        setDiscountCurveId(disc?.id ?? '');
        setDiscountCurve(disc);
        setDividendCurveId(div?.id ?? '');
        setDividendCurve(div);
        const surfaceRow = pricedString(priced, 'vol_surface_id', 'volSurfaceId');
        const savedSurface = entry.sourceRefs?.volSurfaceId ?? (surfaceRow ? await businessIdOf('vol_surface', surfaceRow) : null);
        run.reset();
        if (savedSurface) setVolId(savedSurface);
        else if (surfaceRow) setVolId(`${CALIBRATED_PREFIX}${surfaceRow}`);
        else if (Array.isArray(pricing.vol_surfaces) && pricing.vol_surfaces[0]?.id) setVolId(pricing.vol_surfaces[0].id);
        setTrade((prev) => ({
          ...prev,
          tradeId: row.trade_id || row.name || prev.tradeId,
          optionType: row.option_type || prev.optionType,
          exerciseType: 'European',
          expiryDate: row.expiry_date || prev.expiryDate,
          strike: row.strike ?? prev.strike,
          quantity: row.quantity ?? prev.quantity,
          multiplier: row.multiplier ?? prev.multiplier,
          settlementType: row.settlement_type || prev.settlementType,
          underlyingId: row?.underlying?.underlying_id || row.underlying_id || prev.underlyingId,
          spot: row?.underlying?.spot ?? prev.spot,
          useSpotQuote: !!row?.underlying?.spot_quote_id,
          spotQuoteId: row?.underlying?.spot_quote_id || '',
          currency: row?.underlying?.currency || prev.currency,
        }));
  };

  const validateRequestInputs = (): Record<string, string> => {
    const errs: Record<string, string> = {};
    if (!discountCurve) errs.discountCurve = 'Discount curve is required.';
    if (!volId) errs.volId = 'Vol surface is required.';
    if (!trade.underlyingId.trim()) errs.underlyingId = 'Underlying id is required.';
    if (trade.expiryDate && trade.expiryDate <= asOfDate) errs.expiryDate = 'Expiry must be after the As-Of date.';
    if (trade.useSpotQuote) {
      if (!trade.spotQuoteId.trim()) errs.spotQuoteId = 'Spot quote id is required.';
    } else if (!(trade.spot > 0)) {
      errs.spot = 'Spot must be positive.';
    }
    if (!trade.expiryDate) errs.expiryDate = 'Expiry is required.';
    if (!(trade.strike > 0)) errs.strike = 'Strike must be > 0.';
    if (trade.quantity === 0) errs.quantity = 'Quantity cannot be 0.';
    if (!(trade.multiplier > 0)) errs.multiplier = 'Multiplier must be > 0.';
    return errs;
  };

  const selectedVol = useMemo(() => volSurfaces.find(v => v.id === volId) || null, [volSurfaces, volId]);
  const calibratedVolId = volId.startsWith(CALIBRATED_PREFIX) ? volId.slice(CALIBRATED_PREFIX.length) : null;

  // Map a portal-shaped curve (id, day_counter, points, interpolator,
  // bootstrap_trait, reference_date) onto the orchestrator's inline
  // CurveRef (which forbids extra fields). Role tagged via
  // ``body.role`` so the backend picks discount vs dividend. Points
  // pass through normalizeCurvePointForApi so the legacy
  // ``tenor_number``/``tenor_time_unit`` shape becomes
  // ``tenor: {n, unit}``; ``quote_id`` is forwarded unresolved
  // (the orchestrator's market-data resolution substitutes the value).
  const toThinACurve = (curve: Curve, role: 'discount' | 'dividend'): any => {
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
  // ``payload`` in inline mode; the backend enforces
  // ``kind = 'BlackVolSpec'``. The orchestrator reads
  // ``payload.base.*`` directly; richer payload shapes
  // (SurfaceFromPrices, term_vols, surface_vols) are forwarded
  // verbatim but are base-value-only in production today.
  const toThinAVolSurface = (
    vol: VolSurfaceSpec,
  ): { name: string; kind: string; payload: Record<string, any> } => {
    const base = vol.base || {};
    const baseOut: Record<string, any> = {
      reference_date: base.reference_date || asOfDate,
      calendar: base.calendar || 'NullCalendar',
      business_day_convention: base.business_day_convention || 'Following',
      day_counter: base.day_counter || 'Actual365Fixed',
      shape: base.shape || 'Constant',
    };
    const isSurfaceFromPrices = (base as any)?.shape === 'SurfaceFromPrices';
    if (!isSurfaceFromPrices) {
      baseOut.constant_vol = base.constant_vol ?? 0.2;
    }
    const payload: Record<string, any> = { base: baseOut };
    if (isSurfaceFromPrices) {
      // Base-value-only: forward the surface arrays verbatim so the
      // orchestrator can route the BlackVolSpec payload
      // unchanged; richer-shape handling remains the engine's job.
      if (vol.surface_prices) payload.surface_prices = vol.surface_prices;
      if (vol.price_expiries) payload.price_expiries = vol.price_expiries;
      if (vol.price_strikes) payload.price_strikes = vol.price_strikes;
      if (vol.price_option_type) payload.price_option_type = vol.price_option_type;
      if ((vol as any).spot !== undefined) payload.spot = (vol as any).spot;
      if ((vol as any).spot_quote_id) payload.spot_quote_id = (vol as any).spot_quote_id;
      if ((vol as any).discount_curve_id) payload.discount_curve_id = (vol as any).discount_curve_id;
      if ((vol as any).use_flat_discount_rate !== undefined) payload.use_flat_discount_rate = (vol as any).use_flat_discount_rate;
      if ((vol as any).flat_discount_rate !== undefined) payload.flat_discount_rate = (vol as any).flat_discount_rate;
      if ((vol as any).dividend_curve_id) payload.dividend_curve_id = (vol as any).dividend_curve_id;
      if ((vol as any).use_flat_dividend_rate !== undefined) payload.use_flat_dividend_rate = (vol as any).use_flat_dividend_rate;
      if ((vol as any).flat_dividend_rate !== undefined) payload.flat_dividend_rate = (vol as any).flat_dividend_rate;
      if ((vol as any).surface_interpolator) payload.surface_interpolator = (vol as any).surface_interpolator;
    }
    return {
      name: vol.id || 'inline_vol',
      kind: 'BlackVolSpec',
      payload,
    };
  };

  // Build the top-level inline ``spot`` (SpotQuoteRef). Two branches:
  // an inline ``value`` short-circuits market-data resolution;
  // ``canonical_id`` triggers a market-data lookup. When
  // both are set, the orchestrator uses ``value`` immediately and
  // derives the per-trade ``underlyingId`` from ``canonical_id``.
  // The portal posts both whenever it can so the underlier id is
  // stable across runs.
  const toThinASpot = (): { canonical_id?: string; value?: number } => {
    const out: { canonical_id?: string; value?: number } = {};
    if (trade.useSpotQuote) {
      if (trade.spotQuoteId.trim()) out.canonical_id = trade.spotQuoteId.trim();
    } else {
      out.value = trade.spot;
      if (trade.underlyingId?.trim()) out.canonical_id = trade.underlyingId.trim();
    }
    return out;
  };

  // Inline POST body for ``POST /v1/price/equity-option``. Flat
  // trade body (the backend reads ``option_type`` / ``strike`` /
  // ``quantity`` / ``expiry_date`` / ``settlement`` / ``trade_id``
  // from the equity_option root) + role-tagged top-level curves +
  // top-level vol_surface (BlackVolSpec) + top-level spot. The
  // EquityOptionPriceRequest validator requires all three top-level
  // refs when ``equity_option`` is set inline. The default equity
  // model (analytic Black-Scholes, ``DEFAULT_EQUITY_MODEL_ID``)
  // is selected by the orchestrator — no model field needed.
  const buildThinARequest = async (): Promise<Record<string, any>> => {
    if (!discountCurve || (!selectedVol && !calibratedVolId)) throw new Error('Missing required market inputs');
    const trade_body: Record<string, any> = {
      option_type: trade.optionType,
      strike: trade.strike,
      quantity: trade.quantity,
      expiry_date: trade.expiryDate,
      settlement: trade.settlementType,
      // Contract size (wire quantity = quantity x multiplier) and the only
      // exercise style the route prices (analytic Black-Scholes, European).
      multiplier: trade.multiplier,
      exercise_type: 'European',
    };
    if (trade.tradeId?.trim()) trade_body.trade_id = trade.tradeId.trim();
    const curves: any[] = [toThinACurve(discountCurve, 'discount')];
    if (dividendCurve) curves.push(toThinACurve(dividendCurve, 'dividend'));
    return {
      equity_option: trade_body,
      curves,
      vol_surface: calibratedVolId ? { id: calibratedVolId } : toThinAVolSurface(selectedVol!),
      spot: toThinASpot(),
      as_of: asOfDate,
    };
  };

  // The form record kept on the trade (the market lives in the priced request).
  const buildFormRecord = (): EquityOptionRequest => ({
    pricing: { as_of_date: asOfDate },
    options: [{
      option_type: trade.optionType,
      exercise_type: trade.exerciseType,
      expiry_date: trade.expiryDate,
      strike: trade.strike,
      quantity: trade.quantity,
      multiplier: trade.multiplier,
      settlement_type: trade.settlementType,
      underlying: {
        underlying_id: trade.underlyingId,
        ...(trade.useSpotQuote ? { spot_quote_id: trade.spotQuoteId } : { spot: trade.spot }),
        currency: trade.currency,
      },
    }],
  } as unknown as EquityOptionRequest);

  // What Save writes: the form record, and the priced request with the
  // curves and the surface referenced by id (an editor surface by its saved
  // row, a calibrated surface by its row id).
  const build = async (): Promise<ProductSavePayload<EquityOptionRequest>> => {
    const errs = validateRequestInputs();
    setValidationErrors(errs);
    if (Object.keys(errs).length > 0) throw new ProductInputError(Object.values(errs).join(' '));
    let thin: Record<string, any>;
    try {
      thin = await buildThinARequest();
    } catch (err) {
      throw new ProductInputError(err instanceof Error ? err.message : String(err));
    }
    const curveRefs: Array<Record<string, unknown>> = [];
    const disc = discountCurve as Curve;
    curveRefs.push(isUuid(disc.id) ? { curve_id: disc.id, role: 'discount' } : thin.curves[0]);
    if (dividendCurve) curveRefs.push(isUuid(dividendCurve.id) ? { curve_id: dividendCurve.id, role: 'dividend' } : thin.curves[1]);
    const surfaceRow = calibratedVolId ?? (await rowIdOf('vol_surface', volId));
    if (!surfaceRow) throw new ProductInputError(`the vol surface "${volId}" is not saved.`);
    return {
      form: buildFormRecord(),
      priced: {
        ...(thin.equity_option as Record<string, unknown>),
        pricing: { curves: curveRefs, vol_surface_id: surfaceRow, spot: thin.spot },
      },
      sourceRefs: buildSourceRefs({
        curveSetId,
        curves: [
          { role: 'discount', curveId: discountCurveId },
          { role: 'dividend', curveId: dividendCurveId },
        ],
        volSurfaceId: calibratedVolId ? undefined : volId || undefined,
      }),
    };
  };

  const editor = useProductEditor<EquityOptionRequest>({
    store: equityOptionStore,
    routeId: id,
    basePath: '/products/equity-options',
    pricedIdKey: 'equityOptionId',
    deriveName: deriveEquityOptionName,
    hydrate,
    build,
  });

  const handlePrice = async () => {
    const errs = validateRequestInputs();
    setValidationErrors(errs);
    if (Object.keys(errs).length > 0) return;

    run.start();
    try {
      // Price-arm selection. A saved equity option
      // (appGraph present) prices by-reference: a minimal
      // {equity_option_id, as_of} body, and the orchestrator loads the trade +
      // curves + vol_surface + spot server-side — so we skip the local
      // curve/vol/spot build entirely. An unsaved option prices inline,
      // unchanged: flat-trade-body + top-level curves + top-level
      // vol_surface + top-level spot envelope.
      let request: unknown;
      if (editor.byReference && editor.pricedId) {
        request = { equity_option_id: editor.pricedId, as_of: asOfDate };
      } else {
        request = await buildThinARequest();
      }
      const body = snap.withSnapshot(request);
      const response = await priceEquityOption(body, asOfDate);
      const first = response.success ? response.data?.options?.[0] : undefined;
      run.finish({
        request: body,
        durationMs: response.duration_ms,
        requestId: response.requestId,
        result: first ?? null,
        error: first ? null : !response.success || !response.data ? response.error || 'Pricing failed' : 'No pricing result returned',
        errorInfo: first ? undefined : response.errorInfo,
      });
    } catch (e) {
      run.fail(e instanceof Error ? e.message : 'Pricing failed');
    }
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
      curveEntity(dividendCurve),
      volSurfaceEntity(selectedVol),
    ],
    onSetAsOf: tradeAsOf.setAsOf,
    price: handlePrice,
  });

  const blockers = Object.values(validateRequestInputs());
  const result = run.result;
  const err = (key: string) => validationErrors[key] ?? null;

  return (
    <ProductEditorShell
      editor={editor}
      singular={ui.singular}
      plural={ui.plural}
      subtitle="European equity option (Black-Scholes) on a spot, curves and a volatility surface"
      basePath="/products/equity-options"
      entityPath="/v1/equity-options"
      namePlaceholder="Option name…"
      productSlug="equity-options"
      lastRun={run}
    >
      <TradeLayout
        inputs={
          <>
            <PricingContextCard asOf={tradeAsOf} preflight={preflight.panel}>
              <Field label="Discount curve" error={err('discountCurve')}>
                <CurveSetSelector asOf={asOfDate} label="" curveRole="discount" curveSetId={curveSetId} curveId={discountCurveId} onChangeCurveSet={setCurveSetId} onChangeCurve={(cid, c) => { setDiscountCurveId(cid); setDiscountCurve(c); }} />
              </Field>
              <Field label="Dividend curve (optional)" error={err('dividendCurve')}>
                <CurveSetSelector asOf={asOfDate} label="" curveRole="dividend" curveSetId={curveSetId} curveId={dividendCurveId} onChangeCurveSet={setCurveSetId} onChangeCurve={(cid, c) => { setDividendCurveId(cid); setDividendCurve(c); }} />
              </Field>
              <Field label="Vol surface" htmlFor="eq-vol" error={err('volId')}>
                <select id="eq-vol" className={inputClass} value={volId} onChange={e => setVolId(e.target.value)}>
                  <option value="">Select…</option>
                  {volChoices.usable.map(v => <option key={v.id} value={v.id}>{withDate(v.id, v.base?.reference_date)}</option>)}
                  {volChoices.unusable.map(({ item: v, reason }) => <option key={v.id} value={v.id} className="text-fg-disabled">{withDate(v.id, v.base?.reference_date)} ({reason})</option>)}
                  {(calibratedSurfaces.length > 0 || calibratedVolId) && (
                    <optgroup label="Calibrated from option quotes">
                      {calibratedVolId && !calibratedSurfaces.some(s => s.id === calibratedVolId) && (
                        <option value={volId}>{calibratedVolId}</option>
                      )}
                      {calibratedSurfaces.map(s => (
                        <option key={s.id} value={`${CALIBRATED_PREFIX}${s.id}`}>{s.name} · {s.kind}</option>
                      ))}
                    </optgroup>
                  )}
                </select>
                {calibratedVolId && (
                  <p className="text-xs text-fg-muted mt-1" data-testid="calibrated-surface-note">
                    Priced on the saved calibrated surface by id (the engine reads it as stored). Use the dividend curve it was calibrated with.
                  </p>
                )}
              </Field>
              <Field
                label="Spot"
                htmlFor={trade.useSpotQuote ? 'eq-spot-quote' : 'eq-spot'}
                error={err('spot') ?? err('spotQuoteId')}
                aside={
                  <label className="flex items-center gap-1.5 font-normal text-fg-secondary">
                    <input type="checkbox" className="h-3 w-3 rounded border-line-strong" checked={trade.useSpotQuote} onChange={e => setTrade(p => ({ ...p, useSpotQuote: e.target.checked }))} />
                    Use spot quote id
                  </label>
                }
              >
                {trade.useSpotQuote ? (
                  <input id="eq-spot-quote" className={inputClass} value={trade.spotQuoteId} onChange={e => setTrade(p => ({ ...p, spotQuoteId: e.target.value }))} placeholder="SPOT_QUOTE_ID" />
                ) : (
                  <NumberField id="eq-spot" value={trade.spot} onChange={v => setTrade(p => ({ ...p, spot: v ?? 0 }))} />
                )}
              </Field>
            </PricingContextCard>

            <TradeSection title="Option terms" description="European exercise, analytic Black-Scholes.">
              <FieldGrid>
                <Field label="Underlying id" htmlFor="eq-underlying" error={err('underlyingId')}>
                  <input id="eq-underlying" className={inputClass} value={trade.underlyingId} onChange={e => setTrade(p => ({ ...p, underlyingId: e.target.value }))} />
                </Field>
                <Field label="Option type" htmlFor="eq-type">
                  <OptionSelect id="eq-type" value={trade.optionType} options={['Call', 'Put']} onChange={v => setTrade(p => ({ ...p, optionType: v as 'Call' | 'Put' }))} />
                </Field>
                <Field label="Settlement" htmlFor="eq-settlement">
                  <OptionSelect id="eq-settlement" value={trade.settlementType} options={['Cash', 'Physical']} onChange={v => setTrade(p => ({ ...p, settlementType: v as 'Physical' | 'Cash' }))} />
                </Field>
                <Field label="Expiry date" htmlFor="eq-expiry" error={err('expiryDate')}>
                  <input id="eq-expiry" type="date" className={inputClass} value={trade.expiryDate} onChange={e => setTrade(p => ({ ...p, expiryDate: e.target.value }))} />
                </Field>
                <Field label="Strike" htmlFor="eq-strike" error={err('strike')}>
                  <NumberField id="eq-strike" value={trade.strike} onChange={v => setTrade(p => ({ ...p, strike: v ?? 0 }))} />
                </Field>
                <Field label="Quantity" htmlFor="eq-quantity" error={err('quantity')}>
                  <NumberField id="eq-quantity" value={trade.quantity} onChange={v => setTrade(p => ({ ...p, quantity: v ?? 0 }))} />
                </Field>
                <Field label="Multiplier" htmlFor="eq-multiplier" error={err('multiplier')}>
                  <NumberField id="eq-multiplier" value={trade.multiplier} onChange={v => setTrade(p => ({ ...p, multiplier: v ?? 0 }))} />
                </Field>
                <Field label="Currency">
                  <ReadOnlyValue>{discountCurve?.currency || '—'} (from the discount curve)</ReadOnlyValue>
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
              requestFileName={`equity-option-request-${asOfDate}`}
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
            emptyHint="Set the option inputs and click Price."
            npv={formatAmount(result?.npv, trade.currency, 4)}
            npvNote={`Value of ${trade.quantity} × ${trade.multiplier} ${trade.optionType.toLowerCase()} option(s) on the underlying; a positive quantity is long, a negative one short.`}
            metrics={[
              { label: 'Delta', value: formatNumber(result?.delta, 4) },
              { label: 'Gamma', value: formatNumber(result?.gamma, 6) },
              { label: 'Vega (per 1.00 of vol)', value: formatNumber(result?.vega, 4) },
              { label: 'Theta (per year)', value: formatNumber(result?.theta, 4) },
              { label: 'Rho (per 1.00 of rate)', value: formatNumber(result?.rho, 4) },
              { label: 'Implied volatility', value: formatPercent(result?.implied_vol, 2) },
            ]}
            details={result?.engine_used ? <p className="text-xs text-fg-muted">Engine: <span className="font-mono">{result.engine_used}</span></p> : undefined}
          />
        }
      />
    </ProductEditorShell>
  );
}
