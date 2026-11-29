/**
 * SABR Calibrate: request assembly and response handling, free of React.
 *
 * Calibrate-now (`/v1/calibrate-swaption-vol`) and the fitted-smile sample
 * (`/v1/vol-surfaces/sample`, one SmileSlice query per node) share ONE pricing
 * block (`buildSabrPricingBlock`) so the two can never drift apart.
 */
import type { Curve, CurveSet, TimeUnit } from '../../../../lib/types';
import type { SwaptionVolDiagnostics, VolSurfaceSampleResult } from '../../../../lib/quantra-types';
import type { FittedSmileNode } from '../../../../lib/sabr';
import { indexStore } from '../../../../lib/storage/indices';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import { buildSwaptionVolWirePayload, LINK_QUOTES } from '../../../../lib/storage/volSurfacePayload';
import { swapIndexConventionProblems, type SwapIndexConventions } from '../../../../lib/swapIndexConventions';
import type { MatrixCell } from '../../../../components/ui/Matrix2DEditor';
import { buildVolPricingContext } from '../volPricingContext';
import type { Period } from '../types';
import { todayIso } from '../../../../lib/time';

export type SabrCalibrationCache = NonNullable<VolSurfaceSpec['sabr_last_calibration']>;

/** The workbench inputs a SABR request is assembled from. */
export interface SabrPricingInputs {
  asOfDate: string;
  resolvedCurves: Curve[];
  curveSet: CurveSet | null;
  swapIndexId: string;
  floatIndexId: string;
  /** The swap index conventions the workbench uses (shared with the sampler). */
  swapIndexConventions: SwapIndexConventions;
}

/** Pricing as-of for `subject`: its calibration date, else the workbench As-Of. */
export const pricingAsOfFor = (subject: VolSurfaceSpec, asOfDate: string) => subject.base?.reference_date || asOfDate;

/**
 * Assemble the `pricing` block for `subject`: the shared vol pricing
 * context (curves + indices + swap index + quotes, same assembly as the
 * sampler) plus the SabrCalibrate wire surface. Used by Calibrate-now and
 * the fitted-smile sample request so the two can never drift apart.
 * Throws with an actionable message on any pre-flight rejection.
 */
export async function buildSabrPricingBlock(subject: VolSurfaceSpec, inputs: SabrPricingInputs) {
  const { asOfDate, resolvedCurves, curveSet, swapIndexId, floatIndexId, swapIndexConventions } = inputs;
  const pricingAsOfDate = pricingAsOfFor(subject, asOfDate);
  const ctx = await buildVolPricingContext({
    pricingAsOfDate,
    curveFallbackReferenceDate: asOfDate,
    resolvedCurves,
    curveSetLabel: curveSet?.name || curveSet?.id,
    swaption: { swapIndexId, floatIndexId, conventions: swapIndexConventions },
    loadIndices: () => indexStore.getAll(),
  });
  // The engine rejects OIS swap indices for SABR calibration: checked on
  // the conventions actually sent (kind follows the float index) and on the
  // float index itself; the wire helper also guards the `_OIS` id suffix.
  const problems = swapIndexConventionProblems(
    ctx.swapIndexConventions ?? swapIndexConventions,
    ctx.floatIndex,
    'sabrCalibrate',
  );
  if (problems.length > 0 || ctx.floatIndex?.index_type === 'Overnight') {
    throw new Error(
      problems[0] || `SABR calibration does not accept an OIS swap index ("${floatIndexId}" is an overnight index). Pick an IBOR float index (e.g. EURIBOR_6M).`
    );
  }
  // Build the wire vol-surface payload via the shared helper. This throws
  // VolSurfacePayloadError on any pre-flight rejection (Normal vol type,
  // OIS swap-index, dimension mismatch, non-positive vols).
  const volSurfacePayload = buildSwaptionVolWirePayload(
    subject,
    swapIndexId,
    pricingAsOfDate,
    LINK_QUOTES,
  );
  return {
    pricing: {
      ...ctx.pricing,
      vol_surfaces: [volSurfacePayload],
    },
  };
}

/**
 * One SmileSlice query per calibration node, sampled at per-node absolute
 * strikes (ATM forward + the dense spread grid of the node).
 */
export function buildFittedSmileQueries(
  nodes: FittedSmileNode[],
  subject: VolSurfaceSpec,
  curves: { swapIndexId: string; discountingCurveId: string; forwardingCurveId: string },
) {
  const { swapIndexId, discountingCurveId, forwardingCurveId } = curves;
  const axesExpiries = subject.axes_expiries || [];
  const axesTenors = subject.axes_tenors || [];
  const nTAxes = axesTenors.length;
  if (axesExpiries.length === 0 || nTAxes === 0) throw new Error('surface axes unavailable');
  return nodes.map((node) => {
    const i = Math.floor(node.nodeIndex / nTAxes);
    const j = node.nodeIndex % nTAxes;
    const strikes = node.spreadsBp
      .map((bp) => node.forward + bp / 10000)
      .filter((k) => k > 1e-6);
    return {
      vol_id: subject.id,
      surface_type: 'Swaption',
      swap_index_id: swapIndexId,
      discounting_curve_id: discountingCurveId,
      forwarding_curve_id: forwardingCurveId,
      expiry_grid: {
        grid_type: 'TenorGrid',
        grid: {
          tenors: axesExpiries,
          calendar: subject.base?.calendar || 'TARGET',
          business_day_convention: subject.base?.business_day_convention || 'ModifiedFollowing',
        },
      },
      tenor_grid: { grid_type: 'TenorGrid', grid: { tenors: axesTenors } },
      strike_grid: { axis: 'AbsoluteStrike', strikes },
      output_mode: 'SmileSlice',
      slice_expiry_index: i,
      slice_tenor_index: j,
      options: { allow_extrapolation: true, max_points: 10000 },
    };
  });
}

/**
 * Replace the client-side fitted curves with the engine's own fit, one
 * sampled smile per node. Throws when a slice cannot serve per-strike vols
 * (the caller then keeps the client-side Hagan curves).
 */
export function fittedNodesFromSample(nodes: FittedSmileNode[], results: VolSurfaceSampleResult[]): FittedSmileNode[] {
  if (results.length !== nodes.length) throw new Error('sample result count mismatch');
  return nodes.map((node, qi) => {
    const r = results[qi];
    if (r.error?.error_message) throw new Error(r.error.error_message);
    const strikes = r.strikes || [];
    const vols = r.vols || [];
    if (strikes.length < 2 || vols.length !== strikes.length) {
      throw new Error('sample slice is not per-strike');
    }
    if (!vols.every((v) => Number.isFinite(v) && v > 0)) {
      throw new Error('sample slice has non-finite vols');
    }
    return {
      ...node,
      spreadsBp: strikes.map((k) => (k - node.forward) * 10000),
      fittedVols: vols,
    };
  });
}

/** The diagnostics view of a calibration cached on the surface row. */
export function diagnosticsFromCache(surface: VolSurfaceSpec): SwaptionVolDiagnostics | null {
  const cached = surface.sabr_last_calibration;
  if (!cached) return null;
  return {
    vol_id: surface.id,
    kind: 'SabrCalibrate',
    n_expiries: cached.n_expiries,
    n_tenors: cached.n_tenors,
    alpha_per_node: cached.alpha_per_node,
    beta_per_node: cached.beta_per_node,
    rho_per_node: cached.rho_per_node,
    nu_per_node: cached.nu_per_node,
    forward_per_node: cached.forward_per_node,
    atm_vol_per_node: cached.atm_vol_per_node,
    time_to_expiry_per_node: cached.time_to_expiry_per_node,
    calibration: {
      per_node_rmse: cached.per_node_rmse,
      per_node_max_abs_error: cached.per_node_max_abs_error,
      overall_rmse: cached.overall_rmse,
      converged: cached.converged,
      strikes: cached.strikes,
      per_strike_fit_error: cached.per_strike_fit_error,
    },
    warnings: cached.warnings,
  } as SwaptionVolDiagnostics;
}

/**
 * The cache stored on the surface after a calibration. Mirrors the backend
 * diagnostics field names so the cache is byte-for-byte the response.
 */
export function calibrationCacheFromDiagnostics(
  diag: SwaptionVolDiagnostics,
  nE: number,
  nT: number,
  cachedAt: string,
): SabrCalibrationCache {
  return {
    cached_at: cachedAt,
    n_expiries: diag.n_expiries ?? nE,
    n_tenors: diag.n_tenors ?? nT,
    alpha_per_node: diag.alpha_per_node || [],
    beta_per_node: diag.beta_per_node || [],
    rho_per_node: diag.rho_per_node || [],
    nu_per_node: diag.nu_per_node || [],
    forward_per_node: diag.forward_per_node,
    atm_vol_per_node: diag.atm_vol_per_node,
    time_to_expiry_per_node: diag.time_to_expiry_per_node,
    per_node_rmse: diag.calibration?.per_node_rmse || [],
    per_node_max_abs_error: diag.calibration?.per_node_max_abs_error,
    overall_rmse: diag.calibration?.overall_rmse ?? 0,
    converged: diag.calibration?.converged,
    strikes: diag.calibration?.strikes,
    per_strike_fit_error: diag.calibration?.per_strike_fit_error,
    warnings: diag.warnings,
  };
}

/**
 * A new SabrParams surface holding the calibrated α/β/ρ/ν grids. The source
 * SabrCalibrate surface stays unchanged.
 */
export function sabrParamsSurfaceFromDiagnostics(
  surface: VolSurfaceSpec,
  diagnostics: SwaptionVolDiagnostics,
  fallback: { nE: number; nT: number; expiries: Period[]; tenors: Period[] },
): VolSurfaceSpec {
  const { nE, nT, expiries, tenors } = fallback;
  const today = todayIso();
  const newId = `${surface.id}_calibrated_${today}`;
  const calNE = diagnostics.n_expiries ?? nE;
  const calNT = diagnostics.n_tenors ?? nT;
  // Reshape the per-node flat arrays into (nE × nT) MatrixCell grids. The
  // diagnostics block uses row-major (nExp × nTen) indexing per the
  // SwaptionVolDiagnostics schema.
  const reshape = (flat?: number[]): MatrixCell[][] => {
    const out: MatrixCell[][] = [];
    for (let i = 0; i < calNE; i += 1) {
      const row: MatrixCell[] = [];
      for (let j = 0; j < calNT; j += 1) {
        const v = flat?.[i * calNT + j];
        row.push(Number.isFinite(v) ? (v as MatrixCell) : (NaN as MatrixCell));
      }
      out.push(row);
    }
    return out;
  };
  // Use the diagnostics block's own axes (which equal the surface axes
  // post-finalize) so the new SabrParams surface is dimensionally
  // consistent with the calibrated parameter grids even if the user
  // edited the surface axes after calibration.
  const newAxesExpiries = diagnostics.expiries?.map((p) => ({ n: p.n, unit: p.unit as TimeUnit })) || expiries;
  const newAxesTenors = diagnostics.tenors?.map((p) => ({ n: p.n, unit: p.unit as TimeUnit })) || tenors;
  return {
    id: newId,
    payload_type: 'SwaptionVolSpec',
    base: {
      ...(surface.base || {}),
      shape: 'SabrParams',
      // SabrParams is lognormal-only; mirror SabrCalibrate's existing
      // (already-coerced) volatility_type. ShiftedLognormal carries
      // displacement; copy the value through too.
      volatility_type: surface.base?.volatility_type === 'ShiftedLognormal' ? 'ShiftedLognormal' : 'Lognormal',
    },
    axes_expiries: newAxesExpiries,
    axes_tenors: newAxesTenors,
    sabr_alpha: reshape(diagnostics.alpha_per_node),
    sabr_beta: reshape(diagnostics.beta_per_node),
    sabr_rho: reshape(diagnostics.rho_per_node),
    sabr_nu: reshape(diagnostics.nu_per_node),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

/** Engine errors that carry no detail of their own. */
export const GENERIC_BACKEND_ERROR = /^(QuantLib error|gRPC error|ABORTED|UNKNOWN)\b/i;

/**
 * The /calibrate-swaption-vol endpoint wraps QuantLib's QL_FAIL text
 * into a generic gRPC ABORTED ("QuantLib error") with empty details,
 * so the message is uninformative on its own. /sample-vol-surfaces
 * walks the same calibration code path but propagates the rich text
 * through each query's per-result error field — when the parent's
 * auto-sample produced an error, prefer that as the more informative
 * message and append the raw calibrate error for completeness.
 */
export function composeCalibrateError(raw: string, sampleErrorHint: string | null): string {
  const isGenericBackendError = GENERIC_BACKEND_ERROR.test(raw);
  const sampleHintIsRicher = sampleErrorHint && sampleErrorHint.length > raw.length + 20;
  return isGenericBackendError && sampleHintIsRicher
    ? `${sampleErrorHint}\n\n(Backend returned a generic "${raw}" — message above is from the parallel sample request, which exercises the same SABR calibration internally and propagates QuantLib's exception text.)`
    : raw;
}
