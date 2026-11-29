/**
 * Reading a swaption surface at a cube's nodes (Surface and Validate steps).
 *
 * The engine samples a surface quoted as spreads from the ATM forward (a
 * smile cube) on a `SpreadFromATM` strike axis directly; every other surface
 * (ATM matrix, SABR) is an absolute-strike surface for the sampler, so its
 * strike for a spread s at node (expiry, tenor) is F(expiry, tenor) + s.
 * The forwards F come from the engine too: a spread probe (a smile cube on
 * the same expiries × tenors, one strike 0, sampled on `SpreadFromATM`)
 * returns `atm_levels`, the ATM swap rates of the curves of the request. The
 * probe's vols are never read.
 *
 * Request assembly lives here (pure, given the pricing block); the panels
 * post and map the responses with the functions below.
 */
import type { VolSurfaceSampleResult } from '../../../../../lib/quantra-types';
import type { VolSurfaceSpec } from '../../../../../lib/storage/volSurfaces';
import type { Period } from '../../types';
import { BASE_CONVENTIONS, periodText, type SwaptionCube } from './cube';

/** True when the engine samples `spec` on spreads from the ATM forward. */
export const samplesOnSpreads = (spec: VolSurfaceSpec) => spec.base?.shape === 'SmileCube3D' && spec.strike_kind !== 'Absolute';

export const FORWARD_PROBE_ID = 'forward_probe';

export interface SampleMarket {
  /** The pricing block (curves, indices, swap index) without vol surfaces. */
  pricing: Record<string, unknown>;
  swapIndexId: string;
  discountingCurveId: string;
  forwardingCurveId: string;
}

const expiryGrid = (expiries: Period[]) => ({
  grid_type: 'TenorGrid',
  grid: { tenors: expiries, calendar: BASE_CONVENTIONS.calendar, business_day_convention: BASE_CONVENTIONS.business_day_convention },
});

/** The smile cube whose only use is the forwards (`atm_levels`) of a cube's nodes. */
export function forwardProbeSurface(cube: Pick<SwaptionCube, 'as_of_date' | 'expiries' | 'tenors'>, swapIndexId: string) {
  const n = cube.expiries.length * cube.tenors.length;
  return {
    id: FORWARD_PROBE_ID,
    payload_type: 'SwaptionVolSpec',
    payload: {
      swap_index_id: swapIndexId,
      payload_type: 'SwaptionVolSmileCubeSpec',
      payload: {
        base: { reference_date: cube.as_of_date, ...BASE_CONVENTIONS, shape: 'SmileCube3D', volatility_type: 'Normal', constant_vol: 0.01 },
        expiries: cube.expiries,
        tenors: cube.tenors,
        strikes: [0],
        strike_kind: 'SpreadFromATM',
        vols: { n_1: cube.expiries.length, n_2: cube.tenors.length, n_3: 1, values: Array.from({ length: n }, () => 0.01) },
      },
    },
  };
}

function cubeQuery(volId: string, expiries: Period[], tenors: Period[], axis: 'SpreadFromATM' | 'AbsoluteStrike', strikes: number[], market: SampleMarket, mode: 'Cube' | 'SmileSlice' = 'Cube', slice?: { i: number; j: number }) {
  return {
    vol_id: volId,
    surface_type: 'Swaption',
    swap_index_id: market.swapIndexId,
    discounting_curve_id: market.discountingCurveId,
    forwarding_curve_id: market.forwardingCurveId,
    expiry_grid: expiryGrid(expiries),
    tenor_grid: { grid_type: 'TenorGrid', grid: { tenors } },
    strike_grid: { axis, strikes },
    output_mode: mode,
    options: { allow_extrapolation: true, max_points: 20000 },
    ...(slice ? { slice_expiry_index: slice.i, slice_tenor_index: slice.j } : {}),
  };
}

/**
 * First request: the forwards probe, plus (for a spread surface) the surface
 * itself on `spreads` at every (expiry, tenor) of the cube. Results: [probe,
 * surface?].
 */
export function firstSampleRequest(wireSurface: unknown, spec: VolSurfaceSpec, cube: Pick<SwaptionCube, 'as_of_date' | 'expiries' | 'tenors'>, spreads: number[], market: SampleMarket) {
  const probe = forwardProbeSurface(cube, market.swapIndexId);
  const queries: unknown[] = [cubeQuery(FORWARD_PROBE_ID, cube.expiries, cube.tenors, 'SpreadFromATM', [0], market)];
  if (samplesOnSpreads(spec)) queries.push(cubeQuery(spec.id, cube.expiries, cube.tenors, 'SpreadFromATM', spreads, market));
  return { pricing: { ...market.pricing, vol_surfaces: [wireSurface, probe] }, queries };
}

/** Forwards per node [expiry][tenor] from the probe result. */
export function forwardsFromProbe(probe: VolSurfaceSampleResult | undefined, nE: number, nT: number): number[][] {
  const levels = probe?.atm_levels ?? [];
  if (probe?.error?.error_message) throw new Error(`Forward probe: ${probe.error.error_message}`);
  if (levels.length !== nE * nT) throw new Error(`The engine returned ${levels.length} forwards for ${nE * nT} nodes.`);
  return Array.from({ length: nE }, (_, i) => Array.from({ length: nT }, (__, j) => levels[i * nT + j]));
}

/**
 * Second request (absolute-strike surfaces): one SmileSlice query per node at
 * absolute strikes F + spread (non-positive strikes dropped for lognormal
 * vols). Returns the request and, per query, the spreads it carries.
 */
export function nodeSampleRequest(wireSurface: unknown, spec: VolSurfaceSpec, cube: Pick<SwaptionCube, 'expiries' | 'tenors' | 'volatility_type'>, spreads: number[], forwards: number[][], market: SampleMarket) {
  const positiveOnly = cube.volatility_type === 'Lognormal';
  const plan: Array<{ i: number; j: number; spreads: number[] }> = [];
  const queries: unknown[] = [];
  cube.expiries.forEach((_, i) => cube.tenors.forEach((__, j) => {
    const f = forwards[i][j];
    const kept = spreads.filter((s) => !positiveOnly || f + s > 1e-6);
    if (kept.length === 0) return;
    plan.push({ i, j, spreads: kept });
    queries.push(cubeQuery(spec.id, cube.expiries, cube.tenors, 'AbsoluteStrike', kept.map((s) => f + s), market, 'SmileSlice', { i, j }));
  }));
  return { request: { pricing: { ...market.pricing, vol_surfaces: [wireSurface] }, queries }, plan };
}

/** Model vols [expiry][tenor][spread index] (null = not sampled). */
export type NodeVols = Array<Array<Array<number | null>>>;

/** Vols of a spread-axis Cube result on (nE × nT × spreads). */
export function volsFromCubeResult(r: VolSurfaceSampleResult | undefined, nE: number, nT: number, nS: number): NodeVols {
  if (r?.error?.error_message) throw new Error(r.error.error_message);
  const v = r?.vols ?? [];
  if (v.length !== nE * nT * nS) throw new Error(`The engine returned ${v.length} vols for ${nE * nT * nS} nodes.`);
  return Array.from({ length: nE }, (_, i) => Array.from({ length: nT }, (__, j) => Array.from({ length: nS }, (___, k) => {
    const x = v[(i * nT + j) * nS + k];
    return Number.isFinite(x) ? x : null;
  })));
}

/** Vols of the per-node SmileSlice results, placed on the full spread list. */
export function volsFromNodeResults(results: VolSurfaceSampleResult[], plan: Array<{ i: number; j: number; spreads: number[] }>, nE: number, nT: number, spreads: number[]): NodeVols {
  const out: NodeVols = Array.from({ length: nE }, () => Array.from({ length: nT }, () => spreads.map((): number | null => null)));
  plan.forEach((p, q) => {
    const r = results[q];
    if (r?.error?.error_message) throw new Error(`${r.error.error_message}`);
    const v = r?.vols ?? [];
    p.spreads.forEach((s, k) => {
      const at = spreads.indexOf(s);
      const x = v[k];
      if (at >= 0 && Number.isFinite(x)) out[p.i][p.j][at] = x;
    });
  });
  return out;
}

/** The expiry dates of the probe result (one per cube expiry, the sampler's own dates). */
export function expiryDates(probe: VolSurfaceSampleResult | undefined, cube: Pick<SwaptionCube, 'expiries'>): string[] {
  const ds = probe?.expiries ?? [];
  return cube.expiries.map((e, i) => ds[i] ?? periodText(e));
}

/** A dense spread grid around the quoted strikes (bp steps, the quoted strikes included). */
export function denseSpreads(strikes: number[], stepBp = 25, padBp = 100): number[] {
  if (strikes.length === 0) return [0];
  const lo = Math.min(...strikes) * 1e4 - padBp;
  const hi = Math.max(...strikes) * 1e4 + padBp;
  const out = new Set<number>(strikes.map((k) => Math.round(k * 1e4 * 100) / 100));
  for (let b = Math.ceil(lo / stepBp) * stepBp; b <= hi + 1e-9; b += stepBp) out.add(Math.round(b * 100) / 100);
  return Array.from(out).sort((a, b) => a - b).map((bp) => bp / 1e4);
}
