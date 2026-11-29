import { missingIndexIds } from '../../lib/builtinIndices';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Notice from '../../components/ui/Notice';
import CurveSetSelector from '../../components/products/CurveSetSelector';
import IndexPicker from '../../components/curves/IndexPicker';
import { useAsOfDate } from '../../hooks/useAsOfDate';
import { AnyCurvePoint, Curve, IndexDef, IndexRef, Period, collectIndexRefIds } from '../../lib/types';
import { indexDefWithSourceForApi, normalizeCurveForApi } from '../../lib/api-normalizers';
import { orchestratorPost } from '../../lib/api/orchestrator';
import type { components } from '../../lib/api/_generated/orchestrator';
import { describeVolToolError } from '../../lib/api/volToolErrors';
import { indexStore, storedToRateIndexDef } from '../../lib/storage/indices';
import { getVolSurfaces, VolSurfaceSpec } from '../../lib/storage/volSurfaces';
import {
  buildSwaptionVolWirePayload,
  getSurfaceAxes,
  LINK_QUOTES,
  VolSurfacePayloadError,
} from '../../lib/storage/volSurfacePayload';
import {
  marketSwapIndexConventions,
  swapIndexConventionProblems,
  toSwapIndexInput,
  fromSwapIndexInput,
  type SwapIndexConventions,
} from '../../lib/swapIndexConventions';
import SwapIndexConventionsEditor from '../../components/market-data/SwapIndexConventionsEditor';
import type { SwaptionModelRecord } from '../../lib/storage/swaptionModels';
import type { ModelForm } from './modelAdapter';
import { formStyles } from '../../components/ui/formStyles';
import NumberField from '../../components/ui/NumberField';

function collectIndexIdsFromCurves(curves: Array<{ points?: AnyCurvePoint[] }>): string[] {
  const allPoints = curves.flatMap((c) => c.points || []);
  return collectIndexRefIds(allPoints);
}

function periodLikeToYears(value: any): number {
  if (!value) return NaN;
  if (typeof value === 'number') return value;
  if (typeof value === 'object') {
    const n = Number((value as any).n ?? (value as any).tenor_number);
    const unit = String((value as any).unit ?? (value as any).tenor_time_unit ?? '');
    if (!Number.isFinite(n)) return NaN;
    if (unit === 'Days') return n / 365.0;
    if (unit === 'Weeks') return n / 52.0;
    if (unit === 'Months') return n / 12.0;
    if (unit === 'Years') return n;
  }
  return NaN;
}

function estimateCurveMaxYears(curves: Array<{ points?: AnyCurvePoint[] }>): number {
  let maxYears = 0;
  for (const curve of curves) {
    for (const wrapper of curve.points || []) {
      const point: any = wrapper.point || {};
      const candidates = [
        periodLikeToYears(point.tenor),
        periodLikeToYears({ n: point.tenor_number, unit: point.tenor_time_unit }),
      ];
      for (const years of candidates) {
        if (Number.isFinite(years) && years > maxYears) maxYears = years;
      }
    }
  }
  return maxYears;
}

type CalibrateModelRequest = components['schemas']['CalibrateModelRequest'];
type CalibrateModelResponse = components['schemas']['CalibrateModelResponse'];

async function resolveIndexDefs(ids: string[]): Promise<IndexDef[]> {
  if (ids.length === 0) return [];
  const savedSpecs = await indexStore.getAll();
  const result: IndexDef[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const saved = savedSpecs.find((s) => s.id === id);
    if (!saved) continue;
    const def = storedToRateIndexDef(saved);
    if (def) result.push(def);
  }
  return result;
}

function periodToYears(p: Period): number {
  if (p.unit === 'Days') return p.n / 365.0;
  if (p.unit === 'Weeks') return (p.n * 7) / 365.0;
  if (p.unit === 'Months') return p.n / 12.0;
  if (p.unit === 'Years') return p.n;
  return NaN;
}

/**
 * Build the SwaptionVolSpec wire payload for HW calibration via the shared
 * `buildSwaptionVolWirePayload` helper, plus the period-typed
 * expiries/tenors that the calibration block of the request needs.
 *
 * Pre-Step-2 this function carried its own AtmMatrix-or-Constant routing
 * logic (silently flattening anything else to constant_vol = 0.01); routing
 * a SabrParams or SmileCube surface through it would have broken HW
 * calibration silently. Step 2 dedups the wire-payload build by delegating
 * to the shared helper while keeping this file's specific responsibility:
 * trimming the calibration grid down to the largest subgrid that fits
 * inside the curve horizon (helpers near the corner of the matrix would
 * otherwise walk past the curve's max time during HW calibration).
 *
 * The helper then sees a "trimmed surface" (a copy with subset axes and
 * grid) and emits whatever envelope `surface.base.shape` calls for —
 * AtmMatrix2D today, future shapes by inheritance.
 */
function buildVolSurfacePayload(
  surface: VolSurfaceSpec,
  swapIndexId: string,
  asOfDate: string,
  maxCurveYears: number,
): {
  volSurfacePayload: ReturnType<typeof buildSwaptionVolWirePayload>;
  calibrationExpiries: Period[];
  calibrationTenors: Period[];
} {
  const shape = surface.base?.shape || 'Constant';
  // Constant surfaces have no calibration grid — calibration would need
  // helpers anyway, so let the caller's grid-empty guard fire uniformly.
  if (shape === 'Constant') {
    return {
      volSurfacePayload: buildSwaptionVolWirePayload(surface, swapIndexId, asOfDate, LINK_QUOTES),
      calibrationExpiries: [],
      calibrationTenors: [],
    };
  }

  const { expiries, tenors } = getSurfaceAxes(surface);
  const expiryYears = expiries.map(periodToYears);
  const tenorYears = tenors.map(periodToYears);

  // 0.35Y safety margin keeps generated helper dates inside the curve
  // domain after the calendar roll (mirrors the pre-Step-2 cap).
  const horizonCap = Number.isFinite(maxCurveYears) && maxCurveYears > 0
    ? Math.max(0.25, maxCurveYears - 0.35)
    : Number.POSITIVE_INFINITY;

  let trimmedExpiryIdx: number[] = expiryYears.map((_, i) => i);
  let trimmedTenorIdx: number[] = tenorYears.map((_, i) => i);

  if (Number.isFinite(horizonCap)) {
    let best: { eIdx: number[]; tIdx: number[]; score: number; total: number } | null = null;
    for (let ei = 0; ei < expiryYears.length; ei += 1) {
      for (let ti = 0; ti < tenorYears.length; ti += 1) {
        const eMax = expiryYears[ei];
        const tMax = tenorYears[ti];
        if (!Number.isFinite(eMax) || !Number.isFinite(tMax)) continue;
        if (eMax + tMax > horizonCap) continue;
        const eIdx: number[] = [];
        for (let i = 0; i < expiryYears.length; i += 1) {
          if (expiryYears[i] <= eMax + 1e-9) eIdx.push(i);
        }
        const tIdx: number[] = [];
        for (let i = 0; i < tenorYears.length; i += 1) {
          if (tenorYears[i] <= tMax + 1e-9) tIdx.push(i);
        }
        const score = eIdx.length * tIdx.length;
        const total = eMax + tMax;
        if (!best || score > best.score || (score === best.score && total > best.total)) {
          best = { eIdx, tIdx, score, total };
        }
      }
    }
    if (!best) {
      // No subgrid fits — caller surfaces the "exceeds curve horizon" error.
      return {
        volSurfacePayload: buildSwaptionVolWirePayload(surface, swapIndexId, asOfDate, LINK_QUOTES),
        calibrationExpiries: [],
        calibrationTenors: [],
      };
    }
    trimmedExpiryIdx = best.eIdx;
    trimmedTenorIdx = best.tIdx;
  }

  const trimmedExpiries = trimmedExpiryIdx.map((i) => expiries[i]);
  const trimmedTenors = trimmedTenorIdx.map((i) => tenors[i]);

  function trimGrid<T>(grid: T[][] | undefined): T[][] | undefined {
    if (!grid || grid.length === 0) return grid;
    return trimmedExpiryIdx.map((r) =>
      trimmedTenorIdx.map((c) => (grid[r] ? grid[r][c] : (undefined as unknown as T)))
    );
  }

  // SabrCalibrate's market-vol cube is shaped (nE × nT × nS); trim along
  // both expiry and tenor dimensions so the wire helper's checkCubeShape
  // sees a self-consistent shape. Strike axis is left untouched (it's not
  // in the calibration-horizon constraint).
  function trimCube<T>(cube: T[][][] | undefined): T[][][] | undefined {
    if (!cube || cube.length === 0) return cube;
    return trimmedExpiryIdx.map((r) =>
      trimmedTenorIdx.map((c) => (cube[r]?.[c] ? cube[r][c] : ([] as unknown as T[])))
    );
  }

  // Build a surface copy with subset axes/grid so the helper sees a
  // self-consistent shape. The legacy `expiries`/`tenors: number[]` fields
  // are also trimmed for any downstream code that still reads them; the
  // helper itself prefers `axes_expiries`/`axes_tenors` and won't see the
  // legacy mismatch.
  const trimmedSurface: VolSurfaceSpec = {
    ...surface,
    axes_expiries: trimmedExpiries,
    axes_tenors: trimmedTenors,
    expiries: trimmedExpiryIdx.map((i) => expiryYears[i]),
    tenors: trimmedTenorIdx.map((i) => tenorYears[i]),
    grid: trimGrid(surface.grid as number[][] | undefined) as number[][] | undefined,
    sabr_alpha: trimGrid(surface.sabr_alpha),
    sabr_beta: trimGrid(surface.sabr_beta),
    sabr_rho: trimGrid(surface.sabr_rho),
    sabr_nu: trimGrid(surface.sabr_nu),
    sabr_market_vols: trimCube(surface.sabr_market_vols),
    smile_cube_vols: trimCube(surface.smile_cube_vols),
  };

  return {
    volSurfacePayload: buildSwaptionVolWirePayload(trimmedSurface, swapIndexId, asOfDate, LINK_QUOTES),
    calibrationExpiries: trimmedExpiries,
    calibrationTenors: trimmedTenors,
  };
}

/**
 * The body of the model editor: the Hull-White calibration inputs and the
 * last fit. A model is what a calibration produced: Calibrate reports the
 * fitted model to the editor (not saved yet), Save in the header keeps it.
 */
export default function SwaptionModels({
  model,
  isNew,
  onChange,
}: {
  model: ModelForm;
  isNew: boolean;
  onChange: (update: (previous: ModelForm) => ModelForm) => void;
}) {
  const { asOfDate: globalAsOf } = useAsOfDate();
  // `?vol_surface=<id>`: the surface to calibrate to (link from the Vol workbench's Fit step).
  const [searchParams] = useSearchParams();
  const [linkedSurfaceId] = useState(() => searchParams.get('vol_surface') ?? '');

  const [asOfDate, setAsOfDate] = useState(globalAsOf);
  const [curveSetId, setCurveSetId] = useState('');
  const [discountCurveId, setDiscountCurveId] = useState('');
  const [discountCurve, setDiscountCurve] = useState<Curve | null>(null);
  const [forwardCurveId, setForwardCurveId] = useState('');
  const [forwardCurve, setForwardCurve] = useState<Curve | null>(null);
  const [useSameCurve, setUseSameCurve] = useState(true);
  const [indexRef, setIndexRef] = useState<IndexRef>({ id: 'EURIBOR_6M' });
  const [swaptionVolId, setSwaptionVolId] = useState('');
  const [volSurfaces, setVolSurfaces] = useState<VolSurfaceSpec[]>([]);

  const [modelId, setModelId] = useState(model.id);
  const [aInit, setAInit] = useState(0.03);
  const [sigmaInit, setSigmaInit] = useState(0.01);
  const [calibrateA, setCalibrateA] = useState(true);
  const [calibrateSigma, setCalibrateSigma] = useState(true);
  const [maxIterations, setMaxIterations] = useState(1000);
  const [functionEvaluations, setFunctionEvaluations] = useState(999);
  const [endCriteriaEps, setEndCriteriaEps] = useState(1e-8);
  // Optional bounds on a for a joint fit; blank = engine defaults (0.001 / 1.0).
  const [aLower, setALower] = useState('');
  const [aUpper, setAUpper] = useState('');
  const [lastFit, setLastFit] = useState<CalibrateModelResponse | null>(null);

  // Swap index conventions: market defaults of the selected index (currency
  // fixed leg, index calendar / fixing days / tenor), editable by the user.
  const [indexDef, setIndexDef] = useState<IndexDef | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    resolveIndexDefs([indexRef.id])
      .then((defs) => {
        if (!cancelled) setIndexDef(defs.find((d) => d.id === indexRef.id));
      })
      .catch(() => {
        if (!cancelled) setIndexDef(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [indexRef.id]);
  const marketConventions = useMemo(() => marketSwapIndexConventions(indexDef), [indexDef]);
  const [conventionOverride, setConventionOverride] = useState<{ indexId: string; conventions: SwapIndexConventions } | null>(null);
  const conventionsEdited = conventionOverride !== null && conventionOverride.indexId === indexRef.id;
  const swapIndexConventions: SwapIndexConventions = conventionsEdited
    ? (conventionOverride as { conventions: SwapIndexConventions }).conventions
    : marketConventions.conventions;
  const conventionProblems = useMemo(
    () => (indexDef ? swapIndexConventionProblems(swapIndexConventions, indexDef, 'hullWhite') : []),
    [swapIndexConventions, indexDef],
  );
  const selectedVolSurface = volSurfaces.find((s) => s.id === swaptionVolId);
  const displaySwapIndexId = ((selectedVolSurface as any)?.swap_index_id as string | undefined)?.trim() || `${indexRef.id}_SWAP`;

  const [lastSuccessfulRequest, setLastSuccessfulRequest] = useState<any | null>(null);
  const [calibrating, setCalibrating] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // A new model follows the header As-Of; a saved one keeps its own date.
  useEffect(() => {
    if (isNew) setAsOfDate(globalAsOf);
  }, [globalAsOf, isNew]);

  useEffect(() => {
    // Swaption surfaces only (equity surfaces cannot calibrate a rates model).
    const surfaces = getVolSurfaces().filter((s) => s.payload_type === 'SwaptionVolSpec');
    setVolSurfaces(surfaces);
    if (model.hw_a !== undefined) handleLoadModel(model as SwaptionModelRecord);
    else if (linkedSurfaceId && surfaces.some((s) => s.id === linkedSurfaceId)) setSwaptionVolId(linkedSurfaceId);
    else if (surfaces.length > 0 && !swaptionVolId) setSwaptionVolId(surfaces[0].id);
    // Mount-time initialisation from the loaded model.
  }, []);

  // The model ID is the model's key: report it as it is typed (new models only).
  useEffect(() => {
    if (isNew) onChange((previous) => ({ ...previous, id: modelId }));
  }, [modelId, isNew, onChange]);

  const inputClass = formStyles.input;
  const labelClass = formStyles.label;

  function handleDownloadRequestJson() {
    if (!lastSuccessfulRequest) return;
    const blob = new Blob([JSON.stringify(lastSuccessfulRequest, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `swaption-model-calibration-request-${asOfDate}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  async function handleCalibrate() {
    setError(null);
    setSuccess(null);
    setLastFit(null);
    if (!discountCurve) {
      setError('Please select a discount curve');
      return;
    }
    const actualForward = useSameCurve ? discountCurve : forwardCurve;
    if (!actualForward) {
      setError('Please select a forwarding curve');
      return;
    }
    const volSurface = volSurfaces.find((s) => s.id === swaptionVolId);
    if (!volSurface) {
      setError('Please select a swaption volatility surface');
      return;
    }
    const swapIndexId = ((volSurface as any).swap_index_id as string | undefined)?.trim() || `${indexRef.id}_SWAP`;
    if (maxIterations <= 1) {
      setError('Max iterations must be greater than 1');
      return;
    }
    // Backend currently maps these two limits inversely, so enforce
    // max_iterations < function_evaluations to satisfy QuantLib constraints.
    const requestedMaxIterations = Math.max(2, maxIterations);
    const requestedFunctionEvaluations = Math.max(3, functionEvaluations);
    const safeFunctionEvaluations = Math.max(
      requestedFunctionEvaluations,
      requestedMaxIterations + 1
    );
    const safeMaxIterations = Math.min(
      requestedMaxIterations,
      safeFunctionEvaluations - 1
    );

    const curves: any[] = [
      {
        id: 'discount',
        day_counter: discountCurve.day_counter,
        interpolator: discountCurve.interpolator,
        bootstrap_trait: discountCurve.bootstrap_trait,
        reference_date: discountCurve.reference_date || asOfDate,
        points: discountCurve.points,
      },
    ];
    if (!useSameCurve && actualForward && actualForward.id !== discountCurve.id) {
      curves.push({
        id: 'forward',
        day_counter: actualForward.day_counter,
        interpolator: actualForward.interpolator,
        bootstrap_trait: actualForward.bootstrap_trait,
        reference_date: actualForward.reference_date || asOfDate,
        points: actualForward.points,
      });
    }
    const maxCurveYears = estimateCurveMaxYears(curves);
    // Quote-linked vol cells and curve points are resolved by the
    // orchestrator from market data at the as-of date (LINK_QUOTES); the
    // portal never supplies their values.
    let volSurfacePayload: ReturnType<typeof buildSwaptionVolWirePayload>;
    let calibrationExpiries: Period[];
    let calibrationTenors: Period[];
    try {
      const built = buildVolSurfacePayload(
        volSurface,
        swapIndexId,
        asOfDate,
        maxCurveYears,
      );
      volSurfacePayload = built.volSurfacePayload;
      calibrationExpiries = built.calibrationExpiries;
      calibrationTenors = built.calibrationTenors;
    } catch (err) {
      if (err instanceof VolSurfacePayloadError) {
        setError(err.message);
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to build vol surface payload');
      return;
    }
    if ((volSurface.base?.shape ?? 'Constant') === 'Constant') {
      setError('A constant surface has no expiry and tenor grid to calibrate to: pick an ATM matrix, smile cube or SABR surface.');
      return;
    }
    if (calibrationExpiries.length === 0 || calibrationTenors.length === 0) {
      setError('Selected swaption vol surface grid exceeds curve horizon; choose longer curves or shorter expiries/tenors');
      return;
    }

    const curveIndexIds = collectIndexIdsFromCurves(curves);
    const allIndexIds = Array.from(new Set([indexRef.id, ...curveIndexIds]));
    const resolvedIndices = await resolveIndexDefs(allIndexIds);
    const unresolvedIds = missingIndexIds(allIndexIds, resolvedIndices);
    if (unresolvedIds.length > 0) {
      setError(`Selected curve references unknown indices: ${unresolvedIds.join(', ')}`);
      return;
    }
    const selectedIndexDef = resolvedIndices.find((d) => d.id === indexRef.id);
    // The engine's Hull-White calibration accepts IBOR swap indices with
    // Forward / ModifiedFollowing / no-EOM fixed legs on the index fixing
    // calendar only: block anything else here with the reason.
    const hwProblems = swapIndexConventionProblems(swapIndexConventions, selectedIndexDef, 'hullWhite');
    if (hwProblems.length > 0) {
      setError(hwProblems.join(' '));
      return;
    }
    const lower = aLower.trim() === '' ? undefined : Number(aLower);
    const upper = aUpper.trim() === '' ? undefined : Number(aUpper);
    if ((lower !== undefined && !(lower > 0)) || (upper !== undefined && !(upper > 0))) {
      setError('a bounds must be positive numbers (leave blank for the engine defaults 0.001 / 1.0).');
      return;
    }
    if (lower !== undefined && upper !== undefined && !(lower < upper)) {
      setError(`a lower bound (${lower}) must be below the upper bound (${upper}).`);
      return;
    }
    const swapIndex = toSwapIndexInput(swapIndexId, indexRef.id, swapIndexConventions);

    setCalibrating(true);
    try {
      const request: CalibrateModelRequest = {
        pricing: {
          as_of_date: asOfDate,
          indices: resolvedIndices.map(indexDefWithSourceForApi),
          swap_indices: [swapIndex],
          curves: curves.map(normalizeCurveForApi),
          vol_surfaces: [volSurfacePayload as unknown as components['schemas']['VolSurfaceInput']],
          models: [
            {
              id: modelId,
              payload_type: 'SwaptionModelSpec',
              payload: {
                model_type: 'HullWhiteLattice',
              },
            },
          ],
        },
        model_id: modelId,
        calibration: {
          swaption_vol_id: volSurface.id,
          discount_curve_id: 'discount',
          forwarding_curve_id: useSameCurve ? 'discount' : 'forward',
          swap_index_id: swapIndexId,
          expiries: calibrationExpiries as components['schemas']['Tenor'][],
          tenors: calibrationTenors as components['schemas']['Tenor'][],
          calibrate_a: calibrateA,
          calibrate_sigma: calibrateSigma,
          a_init: aInit,
          sigma_init: sigmaInit,
          ...(lower !== undefined ? { a_lower: lower } : {}),
          ...(upper !== undefined ? { a_upper: upper } : {}),
          max_iterations: safeMaxIterations,
          function_evaluations: safeFunctionEvaluations,
          end_criteria_eps: endCriteriaEps,
        },
      };

      const response = await orchestratorPost<CalibrateModelResponse>(
        '/v1/calibrate-swaption-model',
        request,
      );
      if (!response.ok || !response.data) {
        throw new Error(response.ok ? 'Calibration failed' : describeVolToolError(response.envelope, [volSurface]));
      }
      const calibrated = response.data;
      setLastSuccessfulRequest(request);
      setLastFit(calibrated);
      const fitted: SwaptionModelRecord = {
        id: isNew ? calibrated.model_id || modelId : model.id,
        kind: 'HullWhiteLattice',
        hw_a: calibrated.hw_a ?? aInit,
        hw_sigma: calibrated.hw_sigma ?? sigmaInit,
        rmse: calibrated.rmse,
        num_helpers: calibrated.num_helpers,
        grid_rows: calibrated.grid_rows,
        grid_cols: calibrated.grid_cols,
        grid_points: calibrated.grid_points,
        as_of_date: asOfDate,
        vol_surface_id: volSurface.id,
        discount_curve_id: 'discount',
        forwarding_curve_id: useSameCurve ? 'discount' : 'forward',
        swap_index_id: swapIndexId,
        swap_index: swapIndex,
        ...(lower !== undefined ? { a_lower: lower } : {}),
        ...(upper !== undefined ? { a_upper: upper } : {}),
        ...(typeof calibrated.a_flatness === 'number' ? { a_flatness: calibrated.a_flatness } : {}),
        ...(typeof calibrated.a_poorly_identified === 'boolean' ? { a_poorly_identified: calibrated.a_poorly_identified } : {}),
        createdAt: model.createdAt ?? '',
        updatedAt: model.updatedAt ?? '',
      };
      // The fit becomes the model being edited; Save keeps it.
      onChange((previous) => ({ ...previous, ...fitted, uuid: previous.uuid }));
      setSuccess(
        `Calibrated: a = ${(calibrated.hw_a ?? aInit).toFixed(6)}, sigma = ${(calibrated.hw_sigma ?? sigmaInit).toFixed(6)}. Save to keep this model.`,
      );
    } catch (err) {
      setError(err);
    } finally {
      setCalibrating(false);
    }
  }

  function handleLoadModel(record: SwaptionModelRecord) {
    setModelId(record.id);
    setAInit(record.hw_a);
    setSigmaInit(record.hw_sigma);
    if (record.as_of_date) setAsOfDate(record.as_of_date);
    if (record.vol_surface_id) setSwaptionVolId(record.vol_surface_id);
    setALower(record.a_lower !== undefined ? String(record.a_lower) : '');
    setAUpper(record.a_upper !== undefined ? String(record.a_upper) : '');
    const floatId = record.swap_index?.float_index_id;
    if (record.swap_index && floatId) {
      setIndexRef({ id: floatId });
      setConventionOverride({
        indexId: floatId,
        conventions: fromSwapIndexInput(record.swap_index, marketSwapIndexConventions(undefined).conventions),
      });
    }
  }

  return (
    <>
        {error ? <ErrorBanner error={error} title="Calibration failed" onDismiss={() => setError(null)} /> : null}
        {success ? <Notice onDismiss={() => setSuccess(null)} testId="model-calibrated">{success}</Notice> : null}

        <div className="grid gap-6">
          <section className="bg-surface-raised border border-line rounded-xl p-5">
            <h2 className="text-sm font-semibold text-fg mb-4">Swaption HW Calibration</h2>
            <div className="grid sm:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>As Of Date</label>
                <input type="date" value={asOfDate} onChange={(e) => setAsOfDate(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Model ID</label>
                <input type="text" value={modelId} onChange={(e) => setModelId(e.target.value)} className={`${inputClass} font-mono`} disabled={!isNew} data-testid="model-id" />
                <p className="mt-1 text-xs text-fg-muted">{isNew ? 'Swaptions refer to the model by this ID; it cannot change after the first save.' : 'Fixed: swaptions refer to this ID.'}</p>
              </div>
              <CurveSetSelector
                label="Discounting Curve"
                curveRole="discount"
                curveSetId={curveSetId}
                curveId={discountCurveId}
                onChangeCurveSet={(id) => setCurveSetId(id)}
                onChangeCurve={(id, curve) => {
                  setDiscountCurveId(id);
                  setDiscountCurve(curve);
                }}
              />
              <div>
                <label className="flex items-center gap-2 text-xs text-fg-muted mb-1.5 font-medium">
                  Forwarding Curve
                  <label className="flex items-center gap-1 text-fg-secondary font-normal">
                    <input
                      type="checkbox"
                      checked={useSameCurve}
                      onChange={(e) => setUseSameCurve(e.target.checked)}
                      className="rounded border-line-strong w-3 h-3"
                    />
                    <span className="text-xs">Single-curve mode</span>
                  </label>
                </label>
                {useSameCurve ? (
                  <input type="text" value={discountCurve?.name || 'Select discount curve first'} disabled className={`${inputClass} bg-surface-sunken text-fg-muted`} />
                ) : (
                  <CurveSetSelector
                    label=""
                    curveRole="forward"
                    curveSetId={curveSetId}
                    curveId={forwardCurveId}
                    onChangeCurveSet={(id) => setCurveSetId(id)}
                    onChangeCurve={(id, curve) => {
                      setForwardCurveId(id);
                      setForwardCurve(curve);
                    }}
                  />
                )}
              </div>
              <div>
                <label className={labelClass}>Index</label>
                <IndexPicker label="" value={indexRef} onChange={(ref) => setIndexRef(ref)} filter="Ibor" />
              </div>
              <div>
                <label className={labelClass}>Swaption Vol Surface</label>
                <select value={swaptionVolId} onChange={(e) => setSwaptionVolId(e.target.value)} className={inputClass}>
                  <option value="">Select...</option>
                  {volSurfaces.map((surface) => (
                    <option key={surface.id} value={surface.id}>
                      {surface.id}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mt-4">
              <SwapIndexConventionsEditor
                swapIndexId={displaySwapIndexId}
                conventions={swapIndexConventions}
                source={marketConventions.source}
                edited={conventionsEdited}
                onChange={(next) => setConventionOverride({ indexId: indexRef.id, conventions: next })}
                onReset={() => setConventionOverride(null)}
                problems={conventionProblems}
              />
            </div>
            <div className="grid sm:grid-cols-2 gap-4 mt-4">
              <div>
                <label className={labelClass}>a init</label>
                <NumberField value={aInit} onChange={(v) => v !== null && setAInit(v)} inputClassName={inputClass} aria-label="a init" />
              </div>
              <div>
                <label className={labelClass}>sigma init</label>
                <NumberField value={sigmaInit} onChange={(v) => v !== null && setSigmaInit(v)} inputClassName={inputClass} aria-label="sigma init" />
              </div>
              <div>
                <label className={labelClass}>a lower bound</label>
                <input
                  type="number"
                  step="0.0001"
                  min={0}
                  placeholder="engine default 0.001"
                  value={aLower}
                  onChange={(e) => setALower(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>a upper bound</label>
                <input
                  type="number"
                  step="0.0001"
                  min={0}
                  placeholder="engine default 1.0"
                  value={aUpper}
                  onChange={(e) => setAUpper(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Max Iterations</label>
                <NumberField integer min={1} value={maxIterations} onChange={(v) => v !== null && setMaxIterations(v)} inputClassName={inputClass} aria-label="Max iterations" />
              </div>
              <div>
                <label className={labelClass}>Function Evaluations</label>
                <NumberField integer min={1} value={functionEvaluations} onChange={(v) => v !== null && setFunctionEvaluations(v)} inputClassName={inputClass} aria-label="Function evaluations" />
              </div>
              <div>
                <label className={labelClass}>End Criteria Eps</label>
                <NumberField value={endCriteriaEps} onChange={(v) => v !== null && v > 0 && setEndCriteriaEps(v)} inputClassName={inputClass} aria-label="End criteria eps" />
              </div>
              <div className="flex items-end gap-4 pb-2">
                <label className="flex items-center gap-2 text-xs text-fg-muted">
                  <input type="checkbox" checked={calibrateA} onChange={(e) => setCalibrateA(e.target.checked)} className="rounded border-line-strong" />
                  Calibrate a
                </label>
                <label className="flex items-center gap-2 text-xs text-fg-muted">
                  <input type="checkbox" checked={calibrateSigma} onChange={(e) => setCalibrateSigma(e.target.checked)} className="rounded border-line-strong" />
                  Calibrate sigma
                </label>
              </div>
            </div>
            <p className="text-[11px] text-fg-disabled mt-2">
              The bounds limit a during a joint fit of a and sigma; the fit result reports how well the calibration set identifies a.
            </p>
            {lastFit && (
              <div className="mt-4 border border-line rounded-lg p-3 text-xs text-fg-secondary space-y-1" data-testid="hw-fit-diagnostics">
                <p className="font-semibold text-fg">Fit</p>
                <p>
                  a = <span className="font-mono">{lastFit.hw_a.toFixed(6)}</span> · sigma = <span className="font-mono">{lastFit.hw_sigma.toFixed(6)}</span> · rmse = <span className="font-mono">{lastFit.rmse.toExponential(3)}</span> · helpers = {lastFit.num_helpers} ({lastFit.grid_rows} x {lastFit.grid_cols})
                </p>
                {typeof lastFit.a_flatness === 'number' && (
                  <p>
                    a flatness = <span className="font-mono">{lastFit.a_flatness.toFixed(4)}</span>
                    <span className="text-fg-disabled"> (1 - rmse / max(rmse at 2a, rmse at a/2); 0 = the error does not move with a)</span>
                  </p>
                )}
                {lastFit.a_poorly_identified === true && (
                  <p className="text-warn bg-warn-tint border border-warn-line rounded px-2 py-1" role="alert">
                    a is poorly identified: the calibration error barely changes with a, so the fitted a carries little information. Fix a (untick Calibrate a), add bounds, or calibrate on more expiries and tenors.
                  </p>
                )}
                {lastFit.a_poorly_identified === false && (
                  <p className="text-ok">a is identified by the calibration set.</p>
                )}
              </div>
            )}
            <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                onClick={handleCalibrate}
                disabled={calibrating}
                className="py-3 text-sm font-medium text-accent-fg bg-accent rounded-xl hover:bg-accent-hover disabled:opacity-60"
              >
                {calibrating ? 'Calibrating...' : 'Calibrate Hull-White Model'}
              </button>
              <button
                onClick={handleDownloadRequestJson}
                disabled={!lastSuccessfulRequest}
                title="Download last successful calibration request JSON"
                className="py-3 text-sm font-medium text-fg-secondary bg-surface-raised border border-line-strong rounded-xl hover:bg-surface-sunken disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Request JSON
              </button>
            </div>
          </section>

        </div>
    </>
  );
}
