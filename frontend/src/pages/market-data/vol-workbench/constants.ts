import type { TimeUnit } from '../../../lib/types';
import type { VolSurfaceSpec, VolShape } from '../../../lib/storage/volSurfaces';
import type { Period, SabrParamName, SwaptionSurfaceKind } from './types';

export const SABR_PARAM_NAMES: SabrParamName[] = ['alpha', 'beta', 'rho', 'nu'];
export const SABR_PARAM_LABELS: Record<SabrParamName, string> = {
  alpha: 'α (alpha)',
  beta: 'β (beta)',
  rho: 'ρ (rho)',
  nu: 'ν (nu)',
};
export const SABR_PARAM_FIELDS: Record<SabrParamName, keyof VolSurfaceSpec> = {
  alpha: 'sabr_alpha',
  beta: 'sabr_beta',
  rho: 'sabr_rho',
  nu: 'sabr_nu',
};
export const SABR_PARAM_DEFAULTS: Record<SabrParamName, number> = {
  alpha: NaN,
  beta: 0.5,
  rho: NaN,
  nu: NaN,
};
// Default strike spreads for a fresh SabrCalibrate surface, in rate units
// (decimals): -100bp, -50bp, 0, +50bp, +100bp. Spreads from per-node ATM
// forward, matching quantra_SwaptionSabrCalibrateSpec's strike-axis
// interpretation. Brokers typically quote 5 strikes (ATM±50bp/±100bp) as
// the v1 default.
export const DEFAULT_SABR_CALIBRATE_STRIKES: number[] = [-0.01, -0.005, 0, 0.005, 0.01];
export function shapeForKind(kind: SwaptionSurfaceKind): VolShape {
  if (kind === 'AtmMatrix') return 'AtmMatrix2D';
  if (kind === 'SmileCube') return 'SmileCube3D';
  if (kind === 'SabrParams') return 'SabrParams';
  if (kind === 'SabrCalibrate') return 'SabrCalibrate';
  return 'Constant';
}

export const FAST_EXPIRIES: Period[] = [
  { n: 1, unit: 'Months' }, { n: 6, unit: 'Months' }, { n: 1, unit: 'Years' }, { n: 2, unit: 'Years' }, { n: 5, unit: 'Years' }, { n: 10, unit: 'Years' },
];
export const FAST_TENORS: Period[] = [
  { n: 1, unit: 'Years' }, { n: 3, unit: 'Years' }, { n: 5, unit: 'Years' }, { n: 10, unit: 'Years' }, { n: 20, unit: 'Years' },
];
export const FAST_STRIKES = [-0.01, -0.005, 0, 0.005, 0.01];
export const STANDARD_EXPIRIES: Period[] = [
  { n: 1, unit: 'Months' }, { n: 3, unit: 'Months' }, { n: 6, unit: 'Months' },
  { n: 1, unit: 'Years' }, { n: 2, unit: 'Years' }, { n: 3, unit: 'Years' }, { n: 5, unit: 'Years' }, { n: 7, unit: 'Years' }, { n: 10, unit: 'Years' },
];
export const STANDARD_TENORS: Period[] = [
  { n: 1, unit: 'Years' }, { n: 2, unit: 'Years' }, { n: 3, unit: 'Years' }, { n: 5, unit: 'Years' },
  { n: 7, unit: 'Years' }, { n: 10, unit: 'Years' }, { n: 15, unit: 'Years' }, { n: 20, unit: 'Years' },
];
/**
 * Default tenors of a new SABR surface. A SABR node is calibrated on the swap
 * that starts at the expiry and runs for the tenor, so expiry + tenor must stay
 * inside the curves' horizon; with 10Y as the longest default expiry the
 * longest default tenor is 15Y (25Y, inside a 30Y curve).
 */
export const SABR_DEFAULT_TENORS: Period[] = STANDARD_TENORS.filter(t => !(t.unit === 'Years' && t.n > 15));
export const STANDARD_STRIKES = [-0.02, -0.015, -0.01, -0.0075, -0.005, -0.0025, 0, 0.0025, 0.005, 0.0075, 0.01, 0.015, 0.02];
export const HQ_EXPIRIES: Period[] = [...STANDARD_EXPIRIES, { n: 15, unit: 'Years' }];
export const HQ_TENORS: Period[] = [...STANDARD_TENORS];
export const HQ_STRIKES = STANDARD_STRIKES;
export const PERIOD_UNITS: TimeUnit[] = ['Days', 'Weeks', 'Months', 'Years'];
