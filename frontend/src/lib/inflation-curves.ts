import {
  DEFAULT_INFLATION_CURVE,
  type Curve,
  type InflationCurveConfig,
  type InflationCurveMeasure,
  type InflationPointWrapper,
  type LegacyInflationSwapPillar,
} from './types';


export function cloneDefaultInflationCurve(currency: string): InflationCurveConfig {
  return syncInflationConfig(JSON.parse(JSON.stringify(DEFAULT_INFLATION_CURVE)) as InflationCurveConfig, currency);
}

export function getInflationMeasures(kind: InflationCurveConfig['kind']): InflationCurveMeasure[] {
  return kind === 'YoYInflation' ? ['YoYRate'] : ['ZeroRate'];
}

function getPointType(kind: InflationCurveConfig['kind']): InflationPointWrapper['point_type'] {
  return kind === 'YoYInflation'
    ? 'YearOnYearInflationSwapHelper'
    : 'ZeroCouponInflationSwapHelper';
}

function legacyPillarToPoint(
  pillar: LegacyInflationSwapPillar,
  config: InflationCurveConfig,
): InflationPointWrapper {
  return {
    point_type: getPointType(config.kind),
    point: {
      tenor: pillar.maturity,
      quote_value: pillar.quote_value,
      quote_id: pillar.quote_id,
      swap_observation_lag: config.index.observation_lag,
      calendar: config.calendar,
      payment_convention: config.business_day_convention,
      day_counter: config.day_counter,
      observation_interpolation: 'AsIndex',
      nominal_curve_id: config.kind === 'YoYInflation' ? '' : undefined,
    },
  };
}

export function syncInflationConfig(config: InflationCurveConfig, currency: string): InflationCurveConfig {
  const kind = config.kind || 'ZeroInflation';
  const base = { ...config } as InflationCurveConfig;
  const migratedPoints = Array.isArray(base.points) && base.points.length > 0
    ? base.points
    : (base.pillars || []).map((pillar) => legacyPillarToPoint(pillar, base));

  return {
    ...base,
    index: {
      ...base.index,
      currency,
      kind,
    },
    points: migratedPoints.map((wrapper) => ({
      point_type: getPointType(kind),
      point: {
        ...wrapper.point,
        swap_observation_lag: wrapper.point.swap_observation_lag || base.index.observation_lag,
        calendar: wrapper.point.calendar || base.calendar,
        payment_convention: wrapper.point.payment_convention || base.business_day_convention,
        day_counter: wrapper.point.day_counter || base.day_counter,
        observation_interpolation: wrapper.point.observation_interpolation || 'AsIndex',
        ...(kind === 'YoYInflation'
          ? { nominal_curve_id: wrapper.point.nominal_curve_id || base.index.underlying_zero_index_id || '' }
          : {}),
      },
    })),
    pillars: undefined,
    payload_type: undefined,
  };
}

// Helper `quote_id`s always pass through UNRESOLVED: the orchestrator resolves
// them through market data (curve preview and inflation pricing alike). The
// old default resolved them in the browser from localStorage quote books.
export function buildInflationCurveSpec(
  curve: Curve,
  asOfDate: string,
) {
  const config = curve.inflation_curve;
  if (!config) {
    throw new Error('Inflation curve settings are missing.');
  }

  const normalized = syncInflationConfig(config, curve.currency);
  const emittedPoints = normalized.points;
  return {
    id: curve.id,
    reference_date: curve.reference_date || asOfDate,
    calendar: normalized.calendar,
    business_day_convention: normalized.business_day_convention,
    day_counter: normalized.day_counter,
    interpolator: normalized.interpolator,
    bootstrap_accuracy: normalized.bootstrap_accuracy,
    kind: normalized.kind,
    index_id: normalized.index.id,
    ...(curve.discount_curve_id ? { discount_curve_id: curve.discount_curve_id } : {}),
    allow_extrapolation: normalized.allow_extrapolation,
    points: emittedPoints.map((wrapper) => ({
      point_type: wrapper.point_type,
      point: {
        ...wrapper.point,
        ...(wrapper.point.tenor ? { tenor: wrapper.point.tenor } : {}),
        ...(normalized.kind === 'YoYInflation' && !wrapper.point.nominal_curve_id && curve.discount_curve_id
          ? { nominal_curve_id: curve.discount_curve_id }
          : {}),
      },
    })),
  };
}

/** True when an index carries at least one CPI fixing of its own. */
export function hasBaseFixings(spec: { fixings?: Array<{ date: string; value: number }> }): boolean {
  return Array.isArray(spec.fixings) && spec.fixings.length > 0;
}

/** The base level used when an index has no CPI fixings (a placeholder, not data). */
export const PLACEHOLDER_BASE_FIXING = 100;

/**
 * The `/v1/curve-preview` inflation arm consumes the index body verbatim (no
 * market-data lookup) and the engine bootstrap fails without at least one base
 * CPI fixing to anchor I(0). When the index has none, the preview anchors on a
 * PLACEHOLDER: four monthly fixings of 100 ending at the reference month. The
 * base level cancels out of a zero-coupon fair rate, so the bootstrapped zero
 * rates still equal the swap quotes, but any CPI level shown is relative to
 * that placeholder; the page says so (see `hasBaseFixings`). A spec that
 * already carries fixings is returned untouched.
 */
export function ensureInflationBaseFixings(
  spec: { fixings?: Array<{ date: string; value: number }> },
  referenceDate: string,
): typeof spec & { fixings: Array<{ date: string; value: number }> } {
  if (Array.isArray(spec.fixings) && spec.fixings.length > 0) {
    return spec as typeof spec & { fixings: Array<{ date: string; value: number }> };
  }
  return { ...spec, fixings: synthesiseBaseFixings(referenceDate) };
}

function synthesiseBaseFixings(referenceDate: string): Array<{ date: string; value: number }> {
  const ref = new Date(referenceDate);
  const year = ref.getUTCFullYear();
  const month = ref.getUTCMonth(); // 0-based
  const fixings: Array<{ date: string; value: number }> = [];
  // Four first-of-month fixings ending at the reference month cover an
  // observation lag of up to ~3M with interpolation. Flat placeholder level.
  for (let offset = 3; offset >= 0; offset -= 1) {
    const d = new Date(Date.UTC(year, month - offset, 1));
    fixings.push({ date: d.toISOString().split('T')[0], value: PLACEHOLDER_BASE_FIXING });
  }
  return fixings;
}

export function buildInflationIndexSpec(curve: Curve) {
  if (!curve.inflation_curve) {
    throw new Error('Inflation curve settings are missing.');
  }
  const normalized = syncInflationConfig(curve.inflation_curve, curve.currency);
  return normalized.index;
}

