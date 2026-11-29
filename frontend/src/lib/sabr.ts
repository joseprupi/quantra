/**
 * Pure SABR smile math for the Vol Workbench fitted-smile rendering.
 *
 * `haganLognormalVol` is a TypeScript port of QuantLib's
 * `unsafeSabrVolatility` (ql/termstructures/volatility/sabr.cpp), i.e. the
 * Hagan et al. (2002) lognormal (Black) SABR approximation, including the
 * same near-ATM series expansion QuantLib applies when z is tiny. The engine
 * calibrates per-node SABR parameters with exactly this formula, so a curve
 * computed here from the calibrated (forward, T, alpha, beta, rho, nu) is
 * the fitted smile at that node. Unit tests pin the port against
 * QuantLib-python 1.41 reference values to 1e-9.
 */

export interface SabrNodeParams {
  forward: number;
  timeToExpiry: number;
  alpha: number;
  beta: number;
  rho: number;
  nu: number;
}

/** Machine-epsilon guard mirroring QuantLib's QL_EPSILON * 10 branch. */
const Z_EPSILON = Number.EPSILON * 10;

/**
 * Hagan 2002 lognormal SABR implied vol at an absolute strike.
 * Requires forward > 0, strike > 0, timeToExpiry > 0, alpha > 0,
 * beta in [0, 1], rho in (-1, 1), nu >= 0. Returns NaN on invalid input
 * instead of throwing so chart code can simply skip the point.
 */
export function haganLognormalVol(
  forward: number,
  strike: number,
  timeToExpiry: number,
  alpha: number,
  beta: number,
  rho: number,
  nu: number,
): number {
  if (
    !(forward > 0) || !(strike > 0) || !(timeToExpiry > 0) || !(alpha > 0)
    || !(beta >= 0 && beta <= 1) || !(rho > -1 && rho < 1) || !(nu >= 0)
  ) {
    return NaN;
  }
  const oneMinusBeta = 1.0 - beta;
  const A = Math.pow(forward * strike, oneMinusBeta);
  const sqrtA = Math.sqrt(A);
  let logM: number;
  if (Math.abs(forward - strike) > 1e-12 * Math.max(forward, strike)) {
    logM = Math.log(forward / strike);
  } else {
    const epsilon = (forward - strike) / strike;
    logM = epsilon - 0.5 * epsilon * epsilon;
  }
  const z = (nu / alpha) * sqrtA * logM;
  const B = 1.0 - 2.0 * rho * z + z * z;
  const C = oneMinusBeta * oneMinusBeta * logM * logM;
  const tmp = (Math.sqrt(B) + z - rho) / (1.0 - rho);
  const xx = Math.log(tmp);
  const D = sqrtA * (1.0 + C / 24.0 + (C * C) / 1920.0);
  const d = 1.0 + timeToExpiry * (
    (oneMinusBeta * oneMinusBeta * alpha * alpha) / (24.0 * A)
    + (0.25 * rho * beta * nu * alpha) / sqrtA
    + ((2.0 - 3.0 * rho * rho) * nu * nu) / 24.0
  );
  let multiplier: number;
  if (Math.abs(z * z) > Z_EPSILON) {
    multiplier = z / xx;
  } else {
    multiplier = 1.0 - 0.5 * rho * z - ((3.0 * rho * rho - 2.0) * z * z) / 12.0;
  }
  return (alpha / D) * multiplier * d;
}

/**
 * Dense strike-spread grid (basis points) for the fitted-smile plot: `points`
 * equally spaced values across the entered strike span, extended by
 * `extendFraction` of the span beyond EACH outer strike (default 10% each
 * side, so the total range is ~20% wider than the entered span).
 * `spreadsRate` is the surface's strike axis in rate decimals
 * (e.g. -0.01 = -100bp). Returns [] when no finite spreads exist; a single
 * spread degenerates to a +-50bp window around it.
 */
export function buildSpreadGridBp(
  spreadsRate: number[],
  points: number = 41,
  extendFraction: number = 0.1,
): number[] {
  const bp = spreadsRate.filter((v) => Number.isFinite(v)).map((v) => v * 10000);
  if (bp.length === 0) return [];
  let lo = Math.min(...bp);
  let hi = Math.max(...bp);
  if (hi - lo < 1e-9) {
    lo -= 50;
    hi += 50;
  } else {
    const span = hi - lo;
    lo -= span * extendFraction;
    hi += span * extendFraction;
  }
  const n = Math.max(2, points);
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) {
    out.push(lo + ((hi - lo) * i) / (n - 1));
  }
  return out;
}

/** One (expiry, tenor) node's fitted smile plus the user's market inputs. */
export interface FittedSmileNode {
  /** Row-major node index (i * nTenors + j). */
  nodeIndex: number;
  expiryLabel: string;
  tenorLabel: string;
  forward: number;
  timeToExpiry: number;
  params: SabrNodeParams;
  /** Dense fitted curve: x in bp spread from the node's ATM forward. */
  spreadsBp: number[];
  /** Fitted lognormal vols (decimals), same length as spreadsBp. NaN = skip. */
  fittedVols: number[];
  /** The user's entered strike spreads (bp) with a finite market vol. */
  marketSpreadsBp: number[];
  /** Market vols (decimals) aligned with marketSpreadsBp. */
  marketVols: number[];
}

/**
 * Compute the client-side (Hagan) fitted smile for one node over a dense bp
 * grid. Strikes that fall non-positive (deep negative spread vs a low
 * forward) yield NaN and are skipped by the chart.
 */
export function haganSmileOverGrid(params: SabrNodeParams, spreadsBp: number[]): number[] {
  return spreadsBp.map((bp) => {
    const strike = params.forward + bp / 10000;
    return haganLognormalVol(
      params.forward,
      strike,
      params.timeToExpiry,
      params.alpha,
      params.beta,
      params.rho,
      params.nu,
    );
  });
}
