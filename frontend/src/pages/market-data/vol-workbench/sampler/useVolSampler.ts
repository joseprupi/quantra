import { useEffect, useMemo, useState } from 'react';
import { useVolSurfaceCache } from '../../../../hooks/useVolSurfaceCache';
import { orchestratorPost } from '../../../../lib/api/orchestrator';
import { describeVolToolError } from '../../../../lib/api/volToolErrors';
import type { SampleVolSurfacesResponse, VolSurfaceSampleResult } from '../../../../lib/quantra-types';
import { getVolSurfaces, type VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import type { SurfaceType, SwaptionSurfaceKind, Tab } from '../types';
import type { VolPricingInputs } from '../useVolPricingInputs';
import { buildSampleRequest, type SampleOverrides } from './buildSampleRequest';
import type { SamplerConfig } from './useSamplerConfig';

export interface SamplerSurfaceInputs {
  selectedSurface: VolSurfaceSpec | null;
  volId: string;
  /** Draft PRESENCE (not content): creating/saving/discarding a draft re-samples. */
  draftActive: boolean;
  surfaceType: SurfaceType;
  swaptionKind: SwaptionSurfaceKind;
  setVolSurfaces: (surfaces: VolSurfaceSpec[]) => void;
}

/**
 * Runs the sampler (`/v1/vol-surfaces/sample`) and holds its result, the
 * request that produced it, the trace id, latency / cache state, the
 * compare baseline, the Edit / Sampler view mode and the result tab. Auto-run
 * re-samples 350 ms after any sampling input changes.
 */
export function useVolSampler({
  asOfDate,
  surface,
  pricing,
  config,
  setError,
}: {
  asOfDate: string;
  surface: SamplerSurfaceInputs;
  pricing: VolPricingInputs;
  config: SamplerConfig;
  setError: (error: string | null) => void;
}) {
  const cache = useVolSurfaceCache<SampleVolSurfacesResponse>();
  // Two-mode workbench layout: 'edit' shows the surface inputs + sampling
  // configuration full-width; 'sampler' shows the result tabs full-width.
  // Replaces the prior side-by-side 4/8 grid which left both Matrix2DEditor
  // and the heatmap cramped on typical 1440px screens. Auto-flips to
  // 'sampler' after a user-initiated Sample succeeds (see runSample's
  // autoFlipOnSuccess opt). Auto-run / cache rehits do NOT flip — they may
  // fire while the user is still editing.
  const [viewMode, setViewMode] = useState<'edit' | 'sampler'>('edit');
  // Wall-clock of the last successful sample (cache hit or live response).
  // Drives the "Sampled Xs ago" status pill in the header so the user can
  // tell, while in Edit mode, whether the cached Sampler view is fresh.
  const [lastSampleAt, setLastSampleAt] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>('heatmap');
  // The "Sampled Xs ago" pill refreshes itself (EditorHeaderBar's SampledAgo):
  // a 5 s tick here re-rendered the whole workbench page, equity area
  // included, and reset every chart's zoom.
  const [loading, setLoading] = useState(false);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  // Correlation id of the most recent /v1/vol-surfaces/sample
  // call, held so the Sampler can offer the same "View trace" doorway into
  // /investigate that the product pricing pages do. Set on BOTH the success
  // and error branches of runSample (a failed sample is exactly when someone
  // wants the pipeline logs); cleared at the start of each run.
  const [requestId, setRequestId] = useState<string | undefined>();
  const [cacheHit, setCacheHit] = useState(false);
  const [result, setResult] = useState<SampleVolSurfacesResponse | null>(null);
  const [lastRequest, setLastRequest] = useState<any>(null);
  const [baseline, setBaseline] = useState<VolSurfaceSampleResult | null>(null);
  const [requestNote, setRequestNote] = useState<string | null>(null);

  const { selectedSurface, volId, draftActive, surfaceType, swaptionKind, setVolSurfaces } = surface;
  const sample = result?.results?.[0] || null;

  const buildRequest = (overrides?: SampleOverrides) => buildSampleRequest({
    asOfDate,
    selectedSurface,
    surfaceType,
    outputMode: config.outputMode,
    strikeAxis: config.strikeAxis,
    expiryGridType: config.expiryGridType,
    expiryTenors: config.expiryTenors,
    rangeEndDate: config.rangeEndDate,
    rangeStepN: config.rangeStepN,
    rangeStepUnit: config.rangeStepUnit,
    rangeBusinessOnly: config.rangeBusinessOnly,
    tenorGrid: config.tenorGrid,
    strikes: config.strikes,
    strikeGridError: config.strikeGridError,
    estimatedPoints: config.estimatedPoints,
    maxPoints: config.maxPoints,
    allowExtrapolation: config.allowExtrapolation,
    autoTrimHorizon: config.autoTrimHorizon,
    sliceExpiryIndex: config.sliceExpiryIndex,
    sliceTenorIndex: config.sliceTenorIndex,
    sliceStrike: config.sliceStrike,
    curveSet: pricing.curveSet,
    resolvedCurves: pricing.resolvedCurves,
    availableCurveIds: pricing.availableCurveIds,
    derivedCurveHorizonYears: pricing.derivedCurveHorizonYears,
    discountingCurveId: pricing.discountingCurveId,
    forwardingCurveId: pricing.forwardingCurveId,
    swapIndexId: pricing.swapIndexId,
    floatIndexId: pricing.floatIndexId,
    swapIndexConventions: pricing.swapIndexConventions,
    requestNote,
    setRequestNote,
  }, overrides);

  const runSample = async (
    overrides?: SampleOverrides,
    opts?: { autoFlipOnSuccess?: boolean },
  ) => {
    setError(null);
    setRequestId(undefined);
    let succeeded = false;
    try {
      setVolSurfaces(getVolSurfaces());
      const request = await buildRequest(overrides);
      setLastRequest(request);
      if (config.useCache) {
        const cached = cache.get(request);
        if (cached) {
          setResult(cached);
          setCacheHit(true);
          setLatencyMs(0);
          succeeded = true;
          return;
        }
      }
      setLoading(true);
      const response = await orchestratorPost<SampleVolSurfacesResponse>('/v1/vol-surfaces/sample', request);
      // Capture the correlation id BEFORE the ok-check throw so the trace
      // doorway is available on the error path too (that's when the logs
      // matter most), exactly as on the product pricing pages.
      setRequestId(response.requestId);
      setLatencyMs(response.duration_ms);
      if (!response.ok || !response.data) {
        throw new Error(response.ok ? 'Sampling failed' : describeVolToolError(response.envelope, selectedSurface ? [selectedSurface] : []));
      }
      setResult(response.data);
      if (config.useCache) cache.set(request, response.data);
      setCacheHit(false);
      succeeded = true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sampling failed');
    } finally {
      setLoading(false);
      if (succeeded) {
        setLastSampleAt(Date.now());
        // Only flip the view when the user explicitly clicked "Sample" — the
        // auto-run useEffect (background sampling on every edit) MUST NOT
        // pull focus out of Edit mode, otherwise editing a cell would jerk
        // the user away from the matrix on each keystroke.
        if (opts?.autoFlipOnSuccess) setViewMode('sampler');
      }
    }
  };

  /** The sample action of the Sample / Re-sample buttons and auto-run. */
  const sampleCurrent = (opts?: { autoFlipOnSuccess?: boolean }) =>
    runSample({ outputMode: config.outputMode === 'SmileSlice' ? 'SmileSlice' : 'Cube' }, opts);

  useEffect(() => {
    if (!config.autoRun) return;
    // Swaption forwards are chosen once the curve set and indices are loaded.
    if (surfaceType === 'Swaption' && !pricing.marketReady) return;
    const timer = setTimeout(() => {
      runSample({ outputMode: config.outputMode === 'SmileSlice' ? 'SmileSlice' : 'Cube' });
    }, 350);
    return () => clearTimeout(timer);
  }, [
    config.autoRun,
    tab,
    volId,
    draftActive,
    surfaceType,
    swaptionKind,
    config.strikeAxis,
    pricing.selectedCurveSetId,
    pricing.discountingCurveId,
    pricing.forwardingCurveId,
    pricing.marketReady,
    pricing.floatIndexId,
    pricing.swapIndexId,
    pricing.swapIndexConventions,
    config.expiryGridType,
    config.expiryTenors,
    config.tenorGrid,
    config.strikeGrid,
    config.outputMode,
    config.allowExtrapolation,
    config.maxPoints,
    config.autoTrimHorizon,
  ]);

  /** Forget the last sample (a different surface was opened or a draft started). */
  const resetSample = () => {
    setRequestNote(null);
    setResult(null);
    setBaseline(null);
    setLastRequest(null);
    setLatencyMs(null);
    setCacheHit(false);
    setLastSampleAt(null);
    setViewMode('edit');
  };

  const clearCache = () => {
    cache.clear();
    setCacheHit(false);
  };

  const resultErrors = useMemo(
    () => (result?.results || []).map(r => r.error?.error_message).filter((x): x is string => !!x),
    [result]
  );

  return {
    viewMode,
    setViewMode,
    lastSampleAt,
    tab,
    setTab,
    loading,
    latencyMs,
    requestId,
    cacheHit,
    result,
    sample,
    resultErrors,
    lastRequest,
    baseline,
    setBaseline,
    requestNote,
    runSample,
    sampleCurrent,
    resetSample,
    clearCache,
  };
}

export type VolSampler = ReturnType<typeof useVolSampler>;
