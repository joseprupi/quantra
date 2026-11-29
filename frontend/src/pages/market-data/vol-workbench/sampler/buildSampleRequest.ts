import { MissingConstantVolError } from '../../../../lib/volDefaults';
/**
 * The `/v1/vol-surfaces/sample` request for the workbench's current inputs,
 * with every client-side pre-flight check (strike grid, point budget, curve
 * horizon, SABR node horizon, forward-resolution curves, OIS for SABR
 * calibrate). Throws an actionable Error when the request cannot be sent.
 */
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import { indexStore } from '../../../../lib/storage/indices';
import { buildSwaptionVolWirePayload, LINK_QUOTES, VolSurfacePayloadError } from '../../../../lib/storage/volSurfacePayload';
import { swapIndexConventionProblems, type SwapIndexConventions } from '../../../../lib/swapIndexConventions';
import type { Curve, CurveSet, TimeUnit } from '../../../../lib/types';
import { unsupportedSurfaceReason } from '../helpers';
import { periodLabel, periodToYears } from '../format';
import type { GridType, OutputMode, Period, StrikeAxis, SurfaceType } from '../types';
import { surfaceMatchesType } from '../useVolSurfaceSelection';
import { buildVolPricingContext } from '../volPricingContext';

export type SampleOverrides = Partial<{ outputMode: OutputMode; sliceExpiryIndex: number; sliceTenorIndex: number; sliceStrike: number }>;

export interface SampleRequestInputs {
  asOfDate: string;
  selectedSurface: VolSurfaceSpec | null;
  surfaceType: SurfaceType;
  // sampling definition
  outputMode: OutputMode;
  strikeAxis: StrikeAxis;
  expiryGridType: GridType;
  expiryTenors: Period[];
  rangeEndDate: string;
  rangeStepN: number;
  rangeStepUnit: TimeUnit;
  rangeBusinessOnly: boolean;
  tenorGrid: Period[];
  strikes: number[];
  strikeGridError: string | null;
  estimatedPoints: number;
  maxPoints: number;
  allowExtrapolation: boolean;
  autoTrimHorizon: boolean;
  sliceExpiryIndex: number;
  sliceTenorIndex: number;
  sliceStrike: number;
  // market
  curveSet: CurveSet | null;
  resolvedCurves: Curve[];
  availableCurveIds: string[];
  derivedCurveHorizonYears: number | null;
  discountingCurveId: string;
  forwardingCurveId: string;
  swapIndexId: string;
  floatIndexId: string;
  swapIndexConventions: SwapIndexConventions;
  /** The request note shown when the request was assembled (render-time value). */
  requestNote: string | null;
  /** Called with every note update, in order (the last one wins). */
  setRequestNote: (note: string | null) => void;
}

export async function buildSampleRequest(inputs: SampleRequestInputs, overrides?: SampleOverrides) {
  const {
    asOfDate, selectedSurface, surfaceType,
    outputMode, strikeAxis, expiryGridType, expiryTenors, rangeEndDate, rangeStepN, rangeStepUnit, rangeBusinessOnly,
    tenorGrid, strikes, strikeGridError, estimatedPoints, maxPoints, allowExtrapolation, autoTrimHorizon,
    sliceExpiryIndex, sliceTenorIndex, sliceStrike,
    curveSet, resolvedCurves, availableCurveIds, derivedCurveHorizonYears, discountingCurveId, forwardingCurveId,
    swapIndexId, floatIndexId, swapIndexConventions,
    requestNote, setRequestNote,
  } = inputs;
  if (!selectedSurface) throw new Error('Select a stored vol surface ID');
  if (!surfaceMatchesType(selectedSurface, surfaceType)) throw new Error('Selected surface is incompatible with selected surface type');
  if (strikeGridError) throw new Error(strikeGridError);
  if (strikes.length === 0) throw new Error('Provide at least one strike');
  if (estimatedPoints > maxPoints) throw new Error('Estimated points exceed max_points guardrail');

  const isSmileCubeSurface = surfaceType === 'Swaption' && selectedSurface.base?.shape === 'SmileCube3D';
  const smileCubeIsSpread = isSmileCubeSurface && selectedSurface.strike_kind !== 'Absolute';
  // A smile cube quoted on absolute strikes is sampled on its own strike
  // axis (the spread presets would be negative absolute strikes).
  const sourceStrikes = surfaceType === 'EquityBlack'
    ? ((selectedSurface.strikes && selectedSurface.strikes.length > 0) ? selectedSurface.strikes : strikes)
    : (isSmileCubeSurface && !smileCubeIsSpread && (selectedSurface.axes_strikes?.length || 0) > 0)
      ? (selectedSurface.axes_strikes as number[])
      : ((surfaceType === 'Swaption' && !isSmileCubeSurface && selectedSurface.strikes && selectedSurface.strikes.length > 0)
        ? selectedSurface.strikes
        : strikes);
  const sortedStrikes = [...sourceStrikes].sort((a, b) => a - b);
  for (let i = 1; i < sortedStrikes.length; i += 1) {
    if (!(sortedStrikes[i] > sortedStrikes[i - 1])) {
      throw new Error('Strike grid must be strictly increasing');
    }
  }
  if (surfaceType === 'EquityBlack' && sortedStrikes.some(k => !(k > 0))) {
    throw new Error('EquityBlack requires strictly positive absolute strikes.');
  }

  // The SpreadFromATM sampling axis is offered for smile cubes quoted as
  // spreads from the ATM forward (the engine resolves the forwards from the
  // curves); every other surface samples on absolute strikes.
  const effectiveStrikeAxis: StrikeAxis = smileCubeIsSpread && strikeAxis === 'SpreadFromATM' ? 'SpreadFromATM' : 'AbsoluteStrike';

  // Guard against curve horizon boundary errors (e.g. time past max curve
  // time). For swaption sampling, keep expiry+tenor within a conservative
  // cap. SABR-params surfaces always go through the swap-rate forward
  // resolution path on the backend, so the guard must apply to every
  // output mode for SABR — not just Cube — otherwise a TermSlice or
  // single-point query trips QuantLib's "1st leg: time (X) is past max
  // curve time (Y)" error.
  //
  // The 0.5Y safety margin trims a half-year off the derived horizon so
  // calendar-rolled swap ends (settlement-days + business-day adjustment)
  // don't roll past the curve's interpolation domain. Without it, a
  // (10Y expiry × 20Y tenor) sample against a curve whose helpers max out
  // at 30Y rolls to ~30.29Y and trips the same QuantLib error.
  const HORIZON_SAFETY_MARGIN_YEARS = 0.5;
  const maxTenorYears = Math.max(...tenorGrid.map(periodToYears), 0);
  const horizonRaw = derivedCurveHorizonYears ?? 29.5;
  const horizonCapYears = Math.max(0, horizonRaw - HORIZON_SAFETY_MARGIN_YEARS);
  const horizonSource = derivedCurveHorizonYears !== null ? 'curve-derived' : 'fallback';
  const maxExpiryYearsAllowed = horizonCapYears - maxTenorYears;
  // Both SabrParams and SabrCalibrate go through the same forward-resolution
  // path on the backend (per-node SabrSmileSection or
  // XabrSwaptionVolatilityCube instantiation in
  // finalizeSwaptionVolEntryForPricing), so the horizon guard applies to
  // both kinds in every output mode — not just Cube. SmileSlice / TermSlice
  // queries against a SABR surface still walk the full surface-axes grid
  // before sampling, and trip QuantLib's "1st leg: time (X) is past max
  // curve time (Y)" the moment any (axes_expiry × axes_tenor) node walks
  // past the curve's max time.
  const isSabrParamsSurface =
    surfaceType === 'Swaption' && selectedSurface.base?.shape === 'SabrParams';
  const isSabrCalibrateSurface =
    surfaceType === 'Swaption' && selectedSurface.base?.shape === 'SabrCalibrate';
  const isSabrSurface = isSabrParamsSurface || isSabrCalibrateSurface;
  const shouldGuardHorizon =
    surfaceType === 'Swaption' && (outputMode === 'Cube' || isSabrSurface);
  const droppedExpiries = shouldGuardHorizon ? expiryTenors.filter(p => periodToYears(p) > maxExpiryYearsAllowed) : [];
  const keptExpiries = shouldGuardHorizon ? expiryTenors.filter(p => periodToYears(p) <= maxExpiryYearsAllowed) : expiryTenors;
  const expiryExceedsHorizon = droppedExpiries.length > 0;
  const effectiveExpiryTenors = (shouldGuardHorizon && autoTrimHorizon)
    ? keptExpiries
    : expiryTenors;
  if (shouldGuardHorizon && autoTrimHorizon && droppedExpiries.length > 0) {
    const droppedLabels = droppedExpiries.map(periodLabel).join(', ');
    setRequestNote(
      `Auto-trim (${horizonSource} horizon ${horizonCapYears.toFixed(2)}Y): max tenor=${maxTenorYears.toFixed(2)}Y, max expiry=${maxExpiryYearsAllowed.toFixed(2)}Y, dropped ${droppedExpiries.length} (${droppedLabels}).`
    );
  } else if (expiryExceedsHorizon) {
    setRequestNote(
      `Curve horizon exceeded (${horizonSource} horizon ${horizonCapYears.toFixed(2)}Y): max tenor=${maxTenorYears.toFixed(2)}Y, max expiry=${maxExpiryYearsAllowed.toFixed(2)}Y. ` +
      `Reduce tenor grid, reduce expiries, or enable auto-trim.`
    );
  } else {
    setRequestNote(null);
  }
  if (shouldGuardHorizon && autoTrimHorizon && effectiveExpiryTenors.length === 0) {
    throw new Error('All expiries exceed safe curve horizon for selected tenor grid. Reduce max tenor or expiries.');
  }

  // SABR surfaces (Params AND Calibrate) instantiate one
  // SabrSmileSection (Params) or one full XabrSwaptionVolatilityCube
  // (Calibrate) per (axes_expiry × axes_tenor) node BEFORE sampling runs,
  // inside finalizeSwaptionVolEntryForPricing on the backend. The
  // sampler then trips QuantLib's "1st leg: time (X) is past max curve
  // time (Y)" the moment any of those nodes walks past the curve's max
  // time — even if the sampling grid itself is conservative. The
  // sampling-grid horizon guard above doesn't help here because it only
  // trims the sampling tenor_grid, not the surface's own axes. Check
  // axes against the same conservative cap and throw early so users get
  // a clear, actionable message instead of the QuantLib internal error.
  if (isSabrSurface) {
    const axesExpiries = selectedSurface.axes_expiries || [];
    const axesTenors = selectedSurface.axes_tenors || [];
    if (axesExpiries.length > 0 && axesTenors.length > 0) {
      let worstExpiry = axesExpiries[0];
      let worstTenor = axesTenors[0];
      let worstYears = -Infinity;
      for (const e of axesExpiries) {
        const ey = periodToYears(e);
        for (const t of axesTenors) {
          const total = ey + periodToYears(t);
          if (total > worstYears) {
            worstYears = total;
            worstExpiry = e;
            worstTenor = t;
          }
        }
      }
      if (worstYears > horizonCapYears) {
        throw new Error(
          `SABR surface "${selectedSurface.id}" has a ${isSabrCalibrateSurface ? 'calibrate-cube' : 'calibration'} node (` +
          `${periodLabel(worstExpiry)} expiry × ${periodLabel(worstTenor)} tenor = ${worstYears.toFixed(2)}Y) ` +
          `that walks past the ${horizonSource} curve horizon (${horizonCapYears.toFixed(2)}Y, ` +
          `safety margin ${HORIZON_SAFETY_MARGIN_YEARS}Y below the curve's max time). ` +
          `Trim the surface's axes_expiries/axes_tenors or use a curve set that bootstraps further out.`
        );
      }
    }
  }

  // The backend's strict-mode check requires
  // `pricing.as_of_date == surface.base.reference_date`. The surface's
  // reference_date is its calibration date and is the only date the
  // surface's quotes/grids are guaranteed to be consistent with. Prefer
  // it for every surface type (EquityBlack already did this) and fall
  // back to the workbench's global as-of date only when the surface
  // does not carry one. Otherwise loading a stored example calibrated
  // on a past date and sampling it today produces:
  //   "Strict mode: pricing.as_of_date (today) must equal swaption vol
  //    referenceDate (calibration date)".
  const pricingAsOfDate = selectedSurface.base?.reference_date || asOfDate;

  // Curves (yield curves with points only), indices, swap index and
  // referenced quotes: shared with SABR calibrate + fitted-smile sampling.
  const pricingContext = await buildVolPricingContext({
    pricingAsOfDate,
    curveFallbackReferenceDate: asOfDate,
    resolvedCurves,
    curveSetLabel: curveSet?.name || curveSet?.id,
    swaption: surfaceType === 'Swaption'
      ? { swapIndexId, floatIndexId, conventions: swapIndexConventions }
      : undefined,
    loadIndices: () => indexStore.getAll(),
  });
  const droppedNonRateCurveIds = pricingContext.droppedNonRateCurveIds;
  if (droppedNonRateCurveIds.length > 0 && !requestNote) {
    setRequestNote(
      `Omitting non-rate curves from pricing.curves: ${droppedNonRateCurveIds.join(', ')}.`
    );
  }
  const idxIsOvernight = pricingContext.floatIndex?.index_type === 'Overnight';

  const unsupported = unsupportedSurfaceReason(selectedSurface);
  if (unsupported) throw new Error(unsupported);

  // Swaption surfaces route through the shared helper so the wire shape is
  // driven by `surface.base.shape` (not the dropdown) and the surface owns
  // its own axes. Quote-linked cells go as `quote_ids` (LINK_QUOTES): the
  // orchestrator resolves them at `pricing.as_of_date`. Equity surfaces are
  // constant Black vols only.
  let volSurfacePayload: any;
  if (surfaceType === 'Swaption') {
    try {
      volSurfacePayload = buildSwaptionVolWirePayload(
        selectedSurface,
        swapIndexId,
        pricingAsOfDate,
        LINK_QUOTES,
      );
    } catch (err) {
      if (err instanceof VolSurfacePayloadError) throw err;
      throw new Error(err instanceof Error ? err.message : 'Failed to build swaption vol payload');
    }
  } else {
    volSurfacePayload = {
      id: selectedSurface.id,
      payload_type: 'BlackVolSpec',
      payload: {
        base: {
          reference_date: pricingAsOfDate,
          calendar: selectedSurface.base?.calendar || 'NullCalendar',
          business_day_convention: selectedSurface.base?.business_day_convention || 'Following',
          day_counter: selectedSurface.base?.day_counter || 'Actual365Fixed',
          shape: 'Constant',
          constant_vol: requireConstantVol(selectedSurface),
        },
      },
    };
  }

  const expiryGrid = expiryGridType === 'TenorGrid'
    ? {
      grid_type: 'TenorGrid',
      grid: {
        tenors: effectiveExpiryTenors,
        calendar: selectedSurface.base?.calendar || 'TARGET',
        business_day_convention: selectedSurface.base?.business_day_convention || 'ModifiedFollowing',
      },
    }
    : {
      grid_type: 'RangeGrid',
      grid: {
        start_date: pricingAsOfDate,
        end_date: rangeEndDate,
        step_number: rangeStepN,
        step_time_unit: rangeStepUnit,
        business_days_only: rangeBusinessOnly,
        calendar: selectedSurface.base?.calendar || 'TARGET',
        business_day_convention: selectedSurface.base?.business_day_convention || 'ModifiedFollowing',
      },
    };

  const effectiveMode = surfaceType === 'EquityBlack' ? 'Cube' : (overrides?.outputMode || outputMode);
  const effExpiryIdx = overrides?.sliceExpiryIndex ?? sliceExpiryIndex;
  const effTenorIdx = overrides?.sliceTenorIndex ?? sliceTenorIndex;
  const effStrike = overrides?.sliceStrike ?? sliceStrike;

  // SABR surfaces (Params AND Calibrate) need the sampler to resolve
  // F(expiry, tenor) before sampling so it can instantiate a per-node
  // SabrSmileSection (Params) or run XabrSwaptionVolatilityCube
  // (Calibrate) from the forward. The backend enforces this at
  // the engine and errors out with
  // "SpreadFromATM/SABR swaption sampling requires discounting_curve_id
  // and forwarding_curve_id" when they're missing. SpreadFromATM strike
  // axes would trigger the same path, but they're pinned to AbsoluteStrike
  // here so SABR is the only trigger we actually wire today; add an
  // `effectiveStrikeAxis === 'SpreadFromATM'` term if/when that pin is
  // lifted.
  const surfaceNeedsForwardResolution =
    surfaceType === 'Swaption'
    && (selectedSurface.base?.shape === 'SabrParams' || selectedSurface.base?.shape === 'SabrCalibrate' || smileCubeIsSpread);
  if (surfaceNeedsForwardResolution) {
    const what = smileCubeIsSpread ? 'Spread-from-ATM smile cube' : 'SABR';
    if (!discountingCurveId) {
      throw new Error(`${what} sampling requires a Discounting Curve selection.`);
    }
    if (!forwardingCurveId) {
      throw new Error(`${what} sampling requires a Forwarding Curve selection.`);
    }
    if (!availableCurveIds.includes(discountingCurveId)) {
      throw new Error(`Discounting curve "${discountingCurveId}" is not in the selected curve set.`);
    }
    if (!availableCurveIds.includes(forwardingCurveId)) {
      throw new Error(`Forwarding curve "${forwardingCurveId}" is not in the selected curve set.`);
    }
  }
  // Pre-flight OIS check for SabrCalibrate. The engine rejects OIS
  // underlyings for SabrCalibrate at parse time. Detect via the
  // underlying float index's overnight flag —
  // more accurate than the wire-helper's `_OIS` suffix sniff because the
  // user might have overridden the swap-index id.
  if (isSabrCalibrateSurface) {
    const problems = swapIndexConventionProblems(
      pricingContext.swapIndexConventions ?? swapIndexConventions,
      pricingContext.floatIndex,
      'sabrCalibrate',
    );
    if (problems.length > 0 || idxIsOvernight) {
      throw new Error(problems[0] || `SABR calibration does not accept an OIS swap index (${floatIndexId} is an overnight index).`);
    }
  }

  const query: any = {
    vol_id: selectedSurface.id,
    surface_type: surfaceType,
    expiry_grid: expiryGrid,
    strike_grid: { axis: surfaceType === 'EquityBlack' ? 'AbsoluteStrike' : effectiveStrikeAxis, strikes: sortedStrikes },
    output_mode: effectiveMode,
    options: { allow_extrapolation: allowExtrapolation, max_points: maxPoints },
    ...(surfaceType === 'Swaption' ? { tenor_grid: { grid_type: 'TenorGrid', grid: { tenors: tenorGrid } }, swap_index_id: swapIndexId } : {}),
    ...(surfaceType === 'EquityBlack' ? {} : {}),
    ...(effectiveMode === 'SmileSlice' ? { slice_expiry_index: effExpiryIdx, slice_tenor_index: effTenorIdx } : {}),
    ...(effectiveMode === 'TermSlice' ? { slice_expiry_index: effExpiryIdx, slice_strike: effStrike, slice_strike_is_set: true } : {}),
    ...(effectiveMode === 'ExpirySlice' ? { slice_tenor_index: effTenorIdx, slice_strike: effStrike, slice_strike_is_set: true } : {}),
    ...(surfaceNeedsForwardResolution ? {
      discounting_curve_id: discountingCurveId,
      forwarding_curve_id: forwardingCurveId,
    } : {}),
  };

  const request = {
    pricing: {
      ...pricingContext.pricing,
      vol_surfaces: [volSurfacePayload],
    },
    queries: [query],
  };
  return request;
}

function requireConstantVol(surface: { id?: string; name?: string; base?: { constant_vol?: number } }): number {
  const v = surface.base?.constant_vol;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new MissingConstantVolError(surface.name || surface.id || 'surface');
  return v;
}
