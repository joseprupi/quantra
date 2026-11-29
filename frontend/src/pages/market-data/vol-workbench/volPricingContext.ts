/**
 * One place that assembles the `pricing` block (curves + indices + swap index
 * + quote ids) for every Vol Workbench call that hits the orchestrator: the
 * sampler (`/v1/vol-surfaces/sample`), SABR Calibrate-now
 * (`/v1/calibrate-swaption-vol`) and the fitted-smile sample. Callers add
 * their own `vol_surfaces` entry (built with LINK_QUOTES) and their queries.
 *
 * Quote values are NEVER resolved here: `pricing.quotes` carries ids only and
 * the orchestrator resolves every quote (curve points, vol cells, extra ids)
 * from market data at `pricing.as_of_date`. A missing quote comes back as a
 * typed 422 (`vol_tool_quote_resolution_failed`) naming where it is used.
 *
 * The swap index is built from explicit conventions (the user's, or the market
 * defaults of the float index's currency), never from hardcoded EUR values.
 */
import type { components } from '../../../lib/api/_generated/orchestrator';
import { normalizeCurveForApi, normalizeIndexDefForApi } from '../../../lib/api-normalizers';
import type { StoredIndexSpec } from '../../../lib/storage/indices';
import { storedToRateIndexDef } from '../../../lib/storage/indices';
import {
  marketSwapIndexConventions,
  toSwapIndexInput,
  type SwapIndexConventions,
  type SwapIndexInput,
} from '../../../lib/swapIndexConventions';
import { collectIndexRefIds, type Curve, type IndexDef } from '../../../lib/types';

export type PricingInput = components['schemas']['PricingInput'];
export type QuoteInput = components['schemas']['QuoteInput'];

export interface SwaptionUnderlying {
  swapIndexId: string;
  floatIndexId: string;
  /**
   * The swap index conventions to send. Absent → the market defaults for the
   * float index (`marketSwapIndexConventions`).
   */
  conventions?: SwapIndexConventions;
}

export interface VolPricingContextInput {
  /** `pricing.as_of_date`; quotes are resolved at this date server-side. */
  pricingAsOfDate: string;
  /** Reference date given to curves that carry none (the workbench As-Of). */
  curveFallbackReferenceDate: string;
  /** Curves of the selected curve set. */
  resolvedCurves: Curve[];
  /** Shown in the "no usable yield curve" error. */
  curveSetLabel?: string;
  /** Present for swaption surfaces: adds the float index + swap index. */
  swaption?: SwaptionUnderlying;
  /** Quote ids beyond the curve points' / vol cells' (resolved server-side). */
  extraQuoteIds?: string[];
  /** Index source (the backend-backed index store in the app). */
  loadIndices: () => Promise<StoredIndexSpec[]>;
}

export interface VolPricingContext {
  /** Everything except `vol_surfaces` (and `models`). */
  pricing: {
    as_of_date: string;
    curves: ReturnType<typeof normalizeCurveForApi>[];
    indices: ReturnType<typeof normalizeIndexDefForApi>[];
    swap_indices?: SwapIndexInput[];
    quotes?: QuoteInput[];
  };
  /** Ids of curve-set curves left out of `pricing.curves` (inflation / no points). */
  droppedNonRateCurveIds: string[];
  /** The swaption float index as resolved from the index store, if any. */
  floatIndex?: IndexDef;
  /** The swap index conventions actually sent (swaption only). */
  swapIndexConventions?: SwapIndexConventions;
}

/** Quote ids referenced by curve points (`point.quote_id`). */
export function curveQuoteIds(curves: Curve[]): string[] {
  return Array.from(
    new Set(
      curves
        .flatMap((c) => c.points || [])
        .map((p: any) => p?.point?.quote_id)
        .filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0),
    ),
  );
}

/**
 * Assemble the shared pricing block. Throws an actionable Error when the
 * curve set has no usable yield curve.
 *
 * Inflation curves carry their spec under `inflation_curve` with
 * `points: []` and would trip the backend's "Empty list of points for term
 * structure" check for every query, so only yield curves with points are
 * sent (vol sampling and calibration never need inflation curves).
 */
export async function buildVolPricingContext(input: VolPricingContextInput): Promise<VolPricingContext> {
  const { resolvedCurves, swaption } = input;

  const yieldRateCurves = resolvedCurves.filter(
    (c) => c.role !== 'inflation' && Array.isArray(c.points) && c.points.length > 0,
  );
  const droppedNonRateCurveIds = resolvedCurves.filter((c) => !yieldRateCurves.includes(c)).map((c) => c.id);
  const curves = yieldRateCurves.map((c) =>
    normalizeCurveForApi({
      id: c.id,
      day_counter: c.day_counter,
      interpolator: c.interpolator,
      bootstrap_trait: c.bootstrap_trait,
      reference_date: c.reference_date || input.curveFallbackReferenceDate,
      points: c.points,
    }),
  );
  if (curves.length === 0) {
    const droppedSuffix = droppedNonRateCurveIds.length
      ? ` Curve set${input.curveSetLabel ? ` "${input.curveSetLabel}"` : ''} only contains non-yield or pointless curves (${droppedNonRateCurveIds.join(', ')}).`
      : '';
    throw new Error(`Curve Set is required and must contain at least one yield curve with points.${droppedSuffix}`);
  }

  const indexIds = collectIndexRefIds(resolvedCurves.flatMap((c) => c.points || []));
  if (swaption) indexIds.push(swaption.floatIndexId);
  const uniqueIndexIds = Array.from(new Set(indexIds.filter(Boolean)));
  const storedIndices = await input.loadIndices();
  const resolvedIndices: IndexDef[] = storedIndices
    .filter((i) => uniqueIndexIds.includes(i.id))
    .map((i) => storedToRateIndexDef(i))
    .filter((index): index is IndexDef => !!index);

  const floatIndex = swaption ? resolvedIndices.find((i) => i.id === swaption.floatIndexId) : undefined;
  const swapIndexConventions = swaption
    ? swaption.conventions ?? marketSwapIndexConventions(floatIndex).conventions
    : undefined;
  const swapIndices = swaption && swapIndexConventions
    ? [toSwapIndexInput(swaption.swapIndexId, swaption.floatIndexId, swapIndexConventions)]
    : undefined;

  // Curve-point and vol-cell quote ids are resolved by the orchestrator from
  // the curves / surfaces themselves; `pricing.quotes` only names the extra
  // ids a request depends on (never with a client value).
  const quoteIds = Array.from(
    new Set((input.extraQuoteIds || []).map((id) => id.trim()).filter(Boolean)),
  );
  const quotes: QuoteInput[] = quoteIds.map((id) => ({ id }));

  return {
    pricing: {
      as_of_date: input.pricingAsOfDate,
      curves,
      indices: resolvedIndices.map(normalizeIndexDefForApi),
      ...(swapIndices ? { swap_indices: swapIndices } : {}),
      ...(quotes.length > 0 ? { quotes } : {}),
    },
    droppedNonRateCurveIds,
    floatIndex,
    swapIndexConventions,
  };
}
