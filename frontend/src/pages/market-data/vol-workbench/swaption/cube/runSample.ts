/**
 * Read a swaption surface at (cube expiries × cube tenors × spreads) through
 * `/v1/vol-surfaces/sample` (see sampleCube.ts for the method): the Surface
 * step (a dense spread grid) and the Validate step (the quoted spreads).
 */
import { orchestratorPost } from '../../../../../lib/api/orchestrator';
import { describeVolToolError } from '../../../../../lib/api/volToolErrors';
import type { SampleVolSurfacesResponse } from '../../../../../lib/quantra-types';
import { indexStore } from '../../../../../lib/storage/indices';
import type { VolSurfaceSpec } from '../../../../../lib/storage/volSurfaces';
import { buildSwaptionVolWirePayload, LINK_QUOTES } from '../../../../../lib/storage/volSurfacePayload';
import type { SwapIndexConventions } from '../../../../../lib/swapIndexConventions';
import type { Curve, CurveSet } from '../../../../../lib/types';
import { buildVolPricingContext } from '../../volPricingContext';
import type { SwaptionCube } from './cube';
import {
  expiryDates,
  firstSampleRequest,
  forwardsFromProbe,
  nodeSampleRequest,
  samplesOnSpreads,
  volsFromCubeResult,
  volsFromNodeResults,
  type NodeVols,
} from './sampleCube';

export interface CubeMarketInputs {
  /** Workspace As-Of (reference date of curves that carry none). */
  asOfDate: string;
  curveSet: CurveSet | null;
  resolvedCurves: Curve[];
  swapIndexId: string;
  floatIndexId: string;
  swapIndexConventions: SwapIndexConventions;
  discountingCurveId: string;
  forwardingCurveId: string;
  /** False while the curve set or the index registry is still loading. */
  ready?: boolean;
}

export interface CubeSample {
  /** Model vols [expiry][tenor][spread]. */
  vols: NodeVols;
  /** ATM forward per [expiry][tenor]. */
  forwards: number[][];
  /** Expiry dates the sampler used (one per cube expiry). */
  dates: string[];
  spreads: number[];
  requestIds: string[];
  /** The request bodies, in order (Request JSON). */
  requests: unknown[];
}

export function marketProblem(m: CubeMarketInputs): string | null {
  if (!m.curveSet) return 'Pick a curve set (step 2): forwards and the SABR fit read its curves.';
  if (m.ready === false) return 'Loading the curve set and the indices.';
  if (!m.discountingCurveId || !m.forwardingCurveId) return 'The curve set needs a discounting and a forwarding curve.';
  if (!m.floatIndexId) return 'Pick the float index of the swap index.';
  return null;
}

async function pricingBlock(spec: VolSurfaceSpec, m: CubeMarketInputs) {
  const ctx = await buildVolPricingContext({
    pricingAsOfDate: spec.base?.reference_date || m.asOfDate,
    curveFallbackReferenceDate: m.asOfDate,
    resolvedCurves: m.resolvedCurves,
    curveSetLabel: m.curveSet?.name || m.curveSet?.id,
    swaption: { swapIndexId: m.swapIndexId, floatIndexId: m.floatIndexId, conventions: m.swapIndexConventions },
    loadIndices: () => indexStore.getAll(),
  });
  return ctx.pricing as unknown as Record<string, unknown>;
}

export async function sampleCubeSurface(spec: VolSurfaceSpec, cube: SwaptionCube, spreads: number[], m: CubeMarketInputs, signal?: AbortSignal): Promise<CubeSample> {
  const problem = marketProblem(m);
  if (problem) throw new Error(problem);
  const market = {
    pricing: await pricingBlock(spec, m),
    swapIndexId: m.swapIndexId,
    discountingCurveId: m.discountingCurveId,
    forwardingCurveId: m.forwardingCurveId,
  };
  const wire = buildSwaptionVolWirePayload(spec, m.swapIndexId, spec.base?.reference_date || m.asOfDate, LINK_QUOTES);
  const nE = cube.expiries.length;
  const nT = cube.tenors.length;
  const first = firstSampleRequest(wire, spec, cube, spreads, market);
  const r1 = await orchestratorPost<SampleVolSurfacesResponse>('/v1/vol-surfaces/sample', first, { signal });
  if (!r1.ok) throw new Error(describeVolToolError(r1.envelope, [spec]));
  const results = r1.data.results ?? [];
  const forwards = forwardsFromProbe(results[0], nE, nT);
  const dates = expiryDates(results[0], cube);
  if (samplesOnSpreads(spec)) {
    return { vols: volsFromCubeResult(results[1], nE, nT, spreads.length), forwards, dates, spreads, requestIds: [r1.requestId ?? ''], requests: [first] };
  }
  const second = nodeSampleRequest(wire, spec, cube, spreads, forwards, market);
  const r2 = await orchestratorPost<SampleVolSurfacesResponse>('/v1/vol-surfaces/sample', second.request, { signal });
  if (!r2.ok) throw new Error(describeVolToolError(r2.envelope, [spec]));
  return {
    vols: volsFromNodeResults(r2.data.results ?? [], second.plan, nE, nT, spreads),
    forwards,
    dates,
    spreads,
    requestIds: [r1.requestId ?? '', r2.requestId ?? ''],
    requests: [first, second.request],
  };
}
