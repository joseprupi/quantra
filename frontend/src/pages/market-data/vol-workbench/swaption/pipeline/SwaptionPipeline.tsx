// The swaption area of the Vol workbench as the one pipeline:
// 1 Input (a quote cube) → 2 Fit / edit (use the cube as the surface, SABR
// calibration, or Hull-White on the saved surface) → 3 Surface (the shared
// viewer on the surface read at the cube's expiries on a dense spread grid;
// "sample at my own grid" opens the sampler) → 4 Validate (model − quote at
// every quoted node) → 5 Save (the surface, with provenance: method, input
// sheet, curve set, engine request id). `?vol_surface=<row id>&step=validate`
// opens a saved surface with the cube it was fitted on and validates it.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { formStyles } from '../../../../../components/ui/formStyles';
import { useAsOfDate } from '../../../../../hooks/useAsOfDate';
import { orchestratorPost } from '../../../../../lib/api/orchestrator';
import { describeVolToolError } from '../../../../../lib/api/volToolErrors';
import type { CalibrateSwaptionVolResponse, SwaptionVolDiagnostics } from '../../../../../lib/quantra-types';
import {
  getVolSurfaces,
  refreshVolSurfaces,
  saveVolSurface,
  volSurfaceUuid,
  type VolSurfaceSpec,
} from '../../../../../lib/storage/volSurfaces';
import { expiryTimes } from '../../equity/expiryAxis';
import { ErrorBox, RunButton, StepCard, useLongCall } from '../../equity/ui';
import ResidualSummary, { BP_UNIT, PTS_UNIT } from '../../pipeline/ResidualSummary';
import WorkbenchStepper, { StepSection } from '../../pipeline/WorkbenchStepper';
import { stepAnchor, stepFromParam, type StepId, type StepStatus } from '../../pipeline/steps';
import { useVolPricingInputs } from '../../useVolPricingInputs';
import SurfaceViewer from '../../viewers/SurfaceViewer';
import { SabrPerNodeResultsTable } from '../SabrDiagnosticsTables';
import { buildSabrPricingBlock, calibrationCacheFromDiagnostics } from '../sabrCalibration';
import { isAtmOnly, missingNodes, periodText, surfaceFromCube, type CubeFitMethod, type SwaptionCube } from '../cube/cube';
import { loadCubeSheet, saveCubeSheet } from '../cube/cubeSheets';
import { marketProblem, sampleCubeSurface, type CubeMarketInputs, type CubeSample } from '../cube/runSample';
import { denseSpreads } from '../cube/sampleCube';
import { cubeResidualNodes, cubeViewerGrid, spreadAxes } from '../cube/viewerGrid';
import CubeInputPanel, { type LoadedCube } from './CubeInputPanel';

type Method = CubeFitMethod | 'saved';

interface Fit {
  spec: VolSurfaceSpec;
  method: Method;
  requestId?: string;
  diagnostics?: SwaptionVolDiagnostics;
  /** The cube the fit ran on (a later edit makes the fit stale). */
  cube: SwaptionCube;
}

/** "EUR_SWAP_6M" → "EUR". */
const currencyOf = (swapIndexId: string, fallback = 'EUR') => (/^[A-Z]{3}(?=_)/.exec(swapIndexId)?.[0] ?? fallback);

const METHOD_LABEL: Record<Method, string> = {
  cube: 'the cube as the surface',
  sabr: 'SABR calibration',
  saved: 'a saved surface',
};

function SwaptionPipeline() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [linkedSurface] = useState(() => searchParams.get('vol_surface') ?? undefined);
  const [sheetParam] = useState(() => searchParams.get('sheet') ?? undefined);
  const [focusStep] = useState(() => stepFromParam(searchParams.get('step')));
  const { asOfDate } = useAsOfDate();
  const [loaded, setLoaded] = useState<LoadedCube | null>(null);
  const [surfaces, setSurfaces] = useState<VolSurfaceSpec[]>(() => getVolSurfaces().filter((s) => s.payload_type === 'SwaptionVolSpec'));
  const [method, setMethod] = useState<CubeFitMethod>('cube');
  const [betaValue, setBetaValue] = useState('0.5');
  const [vegaWeighted, setVegaWeighted] = useState(false);
  const [surfaceName, setSurfaceName] = useState('');
  const [fit, setFit] = useState<Fit | null>(null);
  const [fitError, setFitError] = useState<string | null>(null);
  const [surfaceSample, setSurfaceSample] = useState<CubeSample | null>(null);
  const [surfaceError, setSurfaceError] = useState<string | null>(null);
  const [tenorIdx, setTenorIdx] = useState(0);
  const [hideExtrapolation, setHideExtrapolation] = useState(false);
  const [validation, setValidation] = useState<CubeSample | null>(null);
  const [validateError, setValidateError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ id: string; uuid?: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const fitCall = useLongCall();
  const surfaceCall = useLongCall();
  const validateCall = useLongCall();
  const pricing = useVolPricingInputs({ selectedSurfaceShape: fit?.spec.base?.shape ?? (method === 'sabr' ? 'SabrCalibrate' : undefined) });

  useEffect(() => {
    void refreshVolSurfaces().then((rows) => setSurfaces(rows.filter((s) => s.payload_type === 'SwaptionVolSpec'))).catch(() => undefined);
  }, []);

  const cube = loaded?.cube ?? null;
  useEffect(() => {
    if (!cube?.swap_index_id) return;
    // The forwards come from the curve set: until the user picks one, the
    // workbench starts on a set that forwards the swap index's float index
    // (a link from the list sets the surface's own curve set afterwards).
    pricing.setSwapIndexId(cube.swap_index_id);
  }, [cube?.swap_index_id, pricing.curveSets.length]);

  const market: CubeMarketInputs = {
    asOfDate,
    curveSet: pricing.curveSet,
    resolvedCurves: pricing.resolvedCurves,
    swapIndexId: cube?.swap_index_id ?? pricing.swapIndexId,
    floatIndexId: pricing.floatIndexId,
    swapIndexConventions: pricing.swapIndexConventions,
    discountingCurveId: pricing.discountingCurveId,
    forwardingCurveId: pricing.forwardingCurveId,
    ready: pricing.marketReady,
  };
  const marketKey = [market.curveSet?.id, market.floatIndexId, market.discountingCurveId, market.forwardingCurveId, market.swapIndexId, market.ready].join('|');

  const onLoaded = (next: LoadedCube) => {
    setLoaded(next);
    setFit(null);
    setSurfaceSample(null);
    setValidation(null);
    setSaved(null);
    setFitError(null);
    setTenorIdx(0);
  };
  const onEdited = (next: SwaptionCube) => {
    setLoaded((l) => (l ? { ...l, cube: next, sheet: null } : l));
    setValidation(null);
  };

  // --- step 2: fit -----------------------------------------------------------
  const defaultName = cube ? `${cube.swap_index_id} ${method === 'sabr' ? 'SABR' : isAtmOnly(cube) ? 'ATM matrix' : 'smile cube'} ${cube.as_of_date}` : '';
  const runFit = async () => {
    if (!cube) return;
    setFitError(null);
    setSurfaceSample(null);
    setValidation(null);
    setSaved(null);
    const id = (surfaceName.trim() || defaultName).trim();
    let spec: VolSurfaceSpec;
    try {
      spec = surfaceFromCube(cube, id, method, { betaFixed: true, betaValue: Number(betaValue), vegaWeighted });
    } catch (e) {
      setFitError(e instanceof Error ? e.message : String(e));
      return;
    }
    if (method === 'cube') {
      setFit({ spec, method, cube });
      return;
    }
    const problem = marketProblem(market);
    if (problem) {
      setFitError(problem);
      return;
    }
    try {
      const { pricing: block } = await buildSabrPricingBlock(spec, {
        asOfDate,
        resolvedCurves: market.resolvedCurves,
        curveSet: market.curveSet,
        swapIndexId: market.swapIndexId,
        floatIndexId: market.floatIndexId,
        swapIndexConventions: market.swapIndexConventions,
      });
      const res = await fitCall.run((signal) => orchestratorPost<CalibrateSwaptionVolResponse>('/v1/calibrate-swaption-vol', {
        pricing: block,
        vol_id: spec.id,
        discounting_curve_id: market.discountingCurveId,
        forwarding_curve_id: market.forwardingCurveId,
      }, { signal }));
      if (!res.ok) {
        setFitError(describeVolToolError(res.envelope, [spec]));
        return;
      }
      const diag = res.data.diagnostics;
      const withCache = { ...spec, sabr_last_calibration: calibrationCacheFromDiagnostics(diag, cube.expiries.length, cube.tenors.length, new Date().toISOString()) };
      setFit({ spec: withCache, method, requestId: res.requestId, diagnostics: diag, cube });
    } catch (e) {
      setFitError(e instanceof Error ? e.message : String(e));
    }
  };

  // --- step 3: surface ---------------------------------------------------------
  const spreads = useMemo(() => (cube ? denseSpreads(cube.strikes) : []), [cube]);
  const runSurface = useCallback(async () => {
    if (!fit) return;
    setSurfaceError(null);
    try {
      const s = await surfaceCall.run((signal) => sampleCubeSurface(fit.spec, fit.cube, denseSpreads(fit.cube.strikes), market, signal));
      setSurfaceSample(s);
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') setSurfaceError(e instanceof Error ? e.message : String(e));
    }
  }, [fit, marketKey]);
  useEffect(() => {
    if (fit && !marketProblem(market)) void runSurface();
  }, [fit, marketKey]);

  // --- step 4: validate --------------------------------------------------------
  const runValidate = useCallback(async () => {
    if (!fit || !cube) return;
    setValidateError(null);
    try {
      const s = await validateCall.run((signal) => sampleCubeSurface(fit.spec, cube, cube.strikes, market, signal));
      setValidation(s);
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') setValidateError(e instanceof Error ? e.message : String(e));
    }
  }, [fit, cube, marketKey]);
  const residualNodes = useMemo(() => (validation && cube ? cubeResidualNodes(cube, validation) : []), [validation, cube]);

  // --- step 5: save --------------------------------------------------------------
  const save = async () => {
    if (!fit || !loaded) return;
    setSaving(true);
    setSaveError(null);
    try {
      let sheet = loaded.sheet;
      if (!sheet) {
        const res = await saveCubeSheet(loaded.cube, `${fit.spec.id} quotes`, currencyOf(loaded.cube.swap_index_id), loaded.origin);
        if (!res.ok) throw new Error(`Saving the cube: ${res.envelope.error}`);
        sheet = res.sheet;
        setLoaded({ ...loaded, sheet });
      }
      const provenance = {
        method: fit.spec.base?.shape,
        fitted_with: fit.method === 'sabr' ? 'SABR calibration (/v1/calibrate-swaption-vol)' : 'the quote cube as the surface',
        input_sheet_id: sheet.id,
        input_sheet_name: sheet.name,
        input_sheet_version: sheet.version ?? null,
        curve_set_id: market.curveSet?.id ?? null,
        float_index_id: market.floatIndexId,
        discounting_curve_id: market.discountingCurveId,
        forwarding_curve_id: market.forwardingCurveId,
        swap_index_id: market.swapIndexId,
        engine_request_id: fit.requestId ?? validation?.requestIds[0] ?? null,
        as_of_date: fit.cube.as_of_date,
        saved_from: 'vol workbench',
      };
      const spec = { ...fit.spec, provenance } as VolSurfaceSpec;
      await saveVolSurface(spec);
      const rows = await refreshVolSurfaces();
      setSurfaces(rows.filter((s) => s.payload_type === 'SwaptionVolSpec'));
      setSaved({ id: spec.id, uuid: volSurfaceUuid(spec.id) });
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  // --- deep link: a saved surface, the cube it was fitted on, validate ----------
  const linkDone = useRef(false);
  const [linkNote, setLinkNote] = useState<string | null>(null);
  useEffect(() => {
    if (!linkedSurface || linkDone.current) return;
    const spec = surfaces.find((s) => volSurfaceUuid(s.id) === linkedSurface || s.id === linkedSurface);
    if (!spec) return;
    linkDone.current = true;
    const prov = (spec as unknown as { provenance?: Record<string, unknown> }).provenance ?? {};
    const sheetId = typeof prov.input_sheet_id === 'string' ? prov.input_sheet_id : null;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    // The market the surface was fitted on (surfaces saved before the curves
    // were recorded fall back to the set's own discounting / forwarding pick).
    pricing.restoreMarket({
      curveSetId: str(prov.curve_set_id),
      floatIndexId: str(prov.float_index_id),
      discountingCurveId: str(prov.discounting_curve_id),
      forwardingCurveId: str(prov.forwarding_curve_id),
    });
    if (!sheetId) {
      setLinkNote(`“${spec.id}” does not record the quotes it was fitted on (saved before the workbench kept them): load its cube in step 1 (From a saved surface or a saved cube), then Validate.`);
      return;
    }
    void loadCubeSheet(sheetId).then((res) => {
      if (!res.ok) {
        setLinkNote(`The quotes of “${spec.id}” (sheet ${sheetId}) could not be loaded: ${res.envelope.error}`);
        return;
      }
      setLoaded({ cube: res.cube, sheet: res.sheet, origin: `saved cube “${res.sheet.name}”` });
      setMethod(spec.base?.shape === 'SabrCalibrate' ? 'sabr' : 'cube');
      setSurfaceName(spec.id);
      setFit({ spec, method: 'saved', cube: res.cube });
      setSaved({ id: spec.id, uuid: volSurfaceUuid(spec.id) });
      setLinkNote(`Validating “${spec.id}” against the cube it was fitted on, “${res.sheet.name}”.`);
    });
  }, [linkedSurface, surfaces]);
  // Validate a linked surface once its market is ready.
  const autoValidated = useRef(false);
  useEffect(() => {
    if (!linkedSurface || autoValidated.current || !fit || fit.method !== 'saved' || marketProblem(market)) return;
    autoValidated.current = true;
    void runValidate().then(() => {
      if (focusStep) document.getElementById(stepAnchor(focusStep))?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
  }, [fit, marketKey]);

  // --- stepper -------------------------------------------------------------------
  const stale = fit && cube && fit.cube !== cube;
  const status: Record<StepId, StepStatus> = {
    input: cube ? 'done' : 'ready',
    fit: fit && !stale ? 'done' : cube ? 'ready' : 'waiting',
    surface: surfaceSample ? 'done' : fit ? 'ready' : 'waiting',
    validate: validation ? 'done' : fit ? 'ready' : 'waiting',
    save: saved ? 'done' : fit ? 'ready' : 'waiting',
  };
  const notes: Partial<Record<StepId, string>> = {
    input: cube ? `${cube.expiries.length}×${cube.tenors.length}×${cube.strikes.length} ${loaded?.sheet ? 'saved' : 'not saved'}` : 'paste or load a cube',
    fit: fit ? (stale ? 'cube edited: fit again' : METHOD_LABEL[fit.method]) : cube ? 'pick a method' : 'needs a cube',
    surface: surfaceSample ? `${surfaceSample.dates.length} expiries × ${surfaceSample.spreads.length} spreads` : fit ? 'pick a curve set' : 'needs a fit',
    validate: validation ? `RMSE on ${residualNodes.length} quotes` : fit ? 'ready' : 'needs a fit',
    save: saved ? saved.id : fit ? 'ready' : 'needs a fit',
  };
  const goStep = (id: StepId) => {
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      p.set('step', id);
      return p;
    }, { replace: true });
  };

  const view = useMemo(() => (surfaceSample && fit ? cubeViewerGrid(surfaceSample, fit.cube, Math.min(tenorIdx, fit.cube.tenors.length - 1)) : null), [surfaceSample, fit, tenorIdx]);
  const viewTimes = useMemo(() => (view ? expiryTimes(view.grid.expiries, [], fit?.cube.as_of_date) : undefined), [view, fit]);
  const tenorLabel = fit ? periodText(fit.cube.tenors[Math.min(tenorIdx, fit.cube.tenors.length - 1)]) : '';
  const axes = useMemo(() => spreadAxes(view?.grid.strikes ?? [], tenorLabel), [view, tenorLabel]);
  const unit = cube?.volatility_type === 'Normal' ? BP_UNIT : PTS_UNIT;
  const inputClass = formStyles.input;
  const savedUuid = saved?.uuid;

  return (
    <div className="space-y-4" data-testid="sw-pipeline">
      <WorkbenchStepper status={status} notes={notes} testId="sw-steps" onGo={goStep} />
      {linkNote && <div className="p-2 text-xs rounded-lg border border-info-line bg-info-tint text-info" data-testid="sw-link-note">{linkNote}</div>}

      <StepSection id="input">
        <CubeInputPanel
          loaded={loaded}
          onLoaded={onLoaded}
          onEdited={onEdited}
          asOfDate={asOfDate}
          swaptionSurfaces={surfaces}
          defaultSwapIndexId={pricing.swapIndexId}
          sheetParam={linkedSurface ? undefined : sheetParam}
          currency={cube ? currencyOf(cube.swap_index_id) : 'EUR'}
        />
      </StepSection>

      <StepSection id="fit">
        <StepCard step={2} title="Fit / edit" subtitle="Turn the cube into a surface. Swaption forwards come from the curve set (no forwards step): pick it here." requestId={fit?.requestId} testId="sw-fit">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            <label className="text-xs text-fg-secondary">Curve set
              <select className={`${inputClass} mt-1`} value={pricing.selectedCurveSetId} onChange={(e) => pricing.setSelectedCurveSetId(e.target.value)} data-testid="sw-curve-set">
                {pricing.curveSets.length === 0 && <option value="">No curve set</option>}
                {pricing.curveSets.map((cs) => <option key={cs.id} value={cs.id}>{cs.name || cs.id}</option>)}
              </select>
            </label>
            <label className="text-xs text-fg-secondary">Discounting curve
              <select className={`${inputClass} mt-1`} value={pricing.discountingCurveId} onChange={(e) => pricing.setDiscountingCurveId(e.target.value)} data-testid="sw-discount-curve">
                {pricing.discountCurveCandidates.map((id) => <option key={id} value={id}>{pricing.resolvedCurves.find((c) => c.id === id)?.name ?? id}</option>)}
              </select>
            </label>
            <label className="text-xs text-fg-secondary">Forwarding curve
              <select className={`${inputClass} mt-1`} value={pricing.forwardingCurveId} onChange={(e) => pricing.setForwardingCurveId(e.target.value)} data-testid="sw-forward-curve">
                {pricing.forwardCurveCandidates.map((id) => <option key={id} value={id}>{pricing.resolvedCurves.find((c) => c.id === id)?.name ?? id}</option>)}
              </select>
            </label>
            <label className="text-xs text-fg-secondary">Float index of {market.swapIndexId}
              <select className={`${inputClass} mt-1`} value={pricing.floatIndexId} onChange={(e) => pricing.setFloatIndexId(e.target.value)} data-testid="sw-float-index">
                {pricing.floatIndexOptions.map((id) => <option key={id} value={id}>{id}</option>)}
              </select>
            </label>
          </div>
          {pricing.forwardingCurveNote ? (
            <p role="status" className="rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-warn" data-testid="sw-forwarding-note">
              {pricing.forwardingCurveNote}
            </p>
          ) : null}
          <fieldset className="space-y-1 text-xs" data-testid="sw-method">
            <legend className="text-fg-secondary mb-1">Method</legend>
            <label className="flex items-center gap-2">
              <input type="radio" name="sw-method" checked={method === 'cube'} onChange={() => setMethod('cube')} data-testid="sw-method-cube" />
              Use the cube as the surface ({cube && isAtmOnly(cube) ? 'ATM matrix' : 'smile cube'}; the engine interpolates between nodes)
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="sw-method" checked={method === 'sabr'} onChange={() => setMethod('sabr')} disabled={cube?.volatility_type === 'Normal'} data-testid="sw-method-sabr" />
              SABR calibration (α, ρ, ν per node, β fixed){cube?.volatility_type === 'Normal' ? ': needs lognormal vols' : ''}
            </label>
            {method === 'sabr' && (
              <div className="flex gap-3 items-center pl-6">
                <label className="text-fg-secondary">β <input className="w-16 border border-line rounded px-1" value={betaValue} onChange={(e) => setBetaValue(e.target.value)} data-testid="sw-sabr-beta" /></label>
                <label className="flex items-center gap-1"><input type="checkbox" checked={vegaWeighted} onChange={(e) => setVegaWeighted(e.target.checked)} /> Vega-weighted fit</label>
              </div>
            )}
            <div className="text-fg-muted" data-testid="sw-method-hw">
              Hull-White: calibrated on a saved surface in Models → Swaption models.{' '}
              {saved ? <Link className="underline text-info" to={`/models/swaption/new?vol_surface=${encodeURIComponent(saved.id)}`} data-testid="sw-hw-link">Calibrate Hull-White to “{saved.id}”</Link> : 'Save the surface (step 5) first.'}
            </div>
          </fieldset>
          <div className="flex flex-wrap gap-2 items-end">
            <label className="text-xs text-fg-secondary">Surface name
              <input className={`${inputClass} mt-1 w-80`} value={surfaceName} onChange={(e) => setSurfaceName(e.target.value)} placeholder={defaultName} data-testid="sw-surface-name" />
            </label>
            <RunButton label={method === 'sabr' ? 'Calibrate SABR' : 'Build the surface'} running={fitCall.running} elapsedMs={fitCall.elapsedMs} onRun={() => void runFit()} onCancel={fitCall.cancel} disabled={!cube || missingNodes(cube).length > 0} testId="sw-run-fit" />
          </div>
          {cube && missingNodes(cube).length > 0 && <div className="text-xs text-warn">The cube has nodes without a quote: fill them in step 1 to fit.</div>}
          <ErrorBox envelope={null} message={fitError} />
          {fit && (
            <div className="space-y-2" data-testid="sw-fit-result">
              <div className="text-xs text-fg-secondary" data-testid="sw-fit-summary">
                Surface <b>{fit.spec.id}</b> · {fit.spec.base?.shape} · {fit.spec.base?.volatility_type} · from {METHOD_LABEL[fit.method]}{stale ? ' · the cube changed since: fit again' : ''}
              </div>
              {fit.diagnostics && (
                <SabrPerNodeResultsTable diagnostics={fit.diagnostics} expiryLabels={fit.cube.expiries.map(periodText)} tenorLabels={fit.cube.tenors.map(periodText)} />
              )}
            </div>
          )}
        </StepCard>
      </StepSection>

      <StepSection id="surface">
        <StepCard step={3} title="Surface" subtitle="The surface read by the engine at the cube's expiries on a spread grid around the quotes; nodes outside the quoted spreads are extrapolated." requestId={surfaceSample?.requestIds[surfaceSample.requestIds.length - 1]} testId="sw-surface">
          {!fit && <div className="text-xs text-fg-muted">Fit a surface in step 2 first.</div>}
          {fit && (
            <div className="flex flex-wrap gap-2 items-center text-xs">
              <RunButton label="Read the surface" running={surfaceCall.running} elapsedMs={surfaceCall.elapsedMs} onRun={() => void runSurface()} onCancel={surfaceCall.cancel} disabled={!!marketProblem(market)} testId="sw-run-surface" />
              {savedUuid || saved
                ? <Link className="underline text-info" to={`/vol-workbench?surface=${encodeURIComponent(saved!.id)}`} data-testid="sw-own-grid">Sample at my own grid →</Link>
                : <span className="text-fg-muted">Sample at my own grid: save the surface (step 5) first.</span>}
              <span className="text-fg-disabled">{spreads.length} spreads, {spreads.length ? `${Math.round(spreads[0] * 1e4)} to +${Math.round(spreads[spreads.length - 1] * 1e4)} bp` : ''}</span>
            </div>
          )}
          <ErrorBox envelope={null} message={surfaceError ?? (fit ? marketProblem(market) : null)} />
          {view && fit && (
            <SurfaceViewer
              key={`${surfaceSample?.requestIds.join('|')}|${tenorIdx}`}
              surface={view.grid}
              times={viewTimes}
              regions={view.regions}
              forwards={view.forwards}
              hideExtrapolation={hideExtrapolation}
              onHideExtrapolation={setHideExtrapolation}
              requestId={surfaceSample?.requestIds.join('|')}
              axes={axes}
              testPrefix="sw"
              controls={(
                <label className="flex items-center gap-1 text-fg-secondary">Tenor
                  <select className="text-xs border rounded px-1 py-0.5" value={tenorIdx} onChange={(e) => setTenorIdx(Number(e.target.value))} data-testid="sw-surface-tenor">
                    {fit.cube.tenors.map((t, j) => <option key={j} value={j}>{periodText(t)}</option>)}
                  </select>
                </label>
              )}
            />
          )}
        </StepCard>
      </StepSection>

      <StepSection id="validate">
        <StepCard step={4} title="Validate" subtitle="The surface read at every quoted node (same expiry, tenor and spread) against the quote: residual = model − quote." requestId={validation?.requestIds[validation.requestIds.length - 1]} testId="sw-validate">
          <RunButton label="Validate against the cube" running={validateCall.running} elapsedMs={validateCall.elapsedMs} onRun={() => void runValidate()} onCancel={validateCall.cancel} disabled={!fit || !cube || !!marketProblem(market)} testId="sw-run-validate" />
          <ErrorBox envelope={null} message={validateError} />
          {validation && (
            <ResidualSummary
              nodes={residualNodes}
              unit={unit}
              colTitle="Tenor"
              testId="sw-residuals"
              caption={`Residuals in ${unit.label === 'bp' ? 'bp of normal vol' : 'vol points'}. The surface is read through the same sampler a pricing call uses. Arbitrage checks of swaption cubes are an open engine request (no engine check yet).`}
            />
          )}
        </StepCard>
      </StepSection>

      <StepSection id="save">
        <StepCard step={5} title="Save" subtitle="Save the surface with where it comes from: method, the cube (saved as an option sheet when it is not one yet), the curve set and the engine request." testId="sw-save">
          {!fit && <div className="text-xs text-fg-muted">Fit a surface in step 2 first.</div>}
          {fit && (
            <div className="flex flex-wrap gap-3 items-center text-xs">
              <span>Surface <b>{fit.spec.id}</b></span>
              <button type="button" className={formStyles.primaryButton} disabled={saving || !!saved || fit.method === 'saved'} onClick={() => void save()} data-testid="sw-save-surface">
                {saved ? 'Saved' : saving ? 'Saving…' : 'Save surface'}
              </button>
              {saved && savedUuid && <Link className="underline text-info" to={`/vol-surfaces/${encodeURIComponent(savedUuid)}`} data-testid="sw-open-in-list">Open in Vol surfaces</Link>}
              {saved && <Link className="underline text-info" to={`/models/swaption/new?vol_surface=${encodeURIComponent(saved.id)}`}>Calibrate Hull-White on it</Link>}
            </div>
          )}
          <ErrorBox envelope={null} message={saveError} />
        </StepCard>
      </StepSection>
    </div>
  );
}

export default memo(SwaptionPipeline);
