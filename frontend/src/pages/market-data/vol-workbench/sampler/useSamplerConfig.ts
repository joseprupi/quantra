import { useEffect, useMemo, useState } from 'react';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import type { TimeUnit } from '../../../../lib/types';
import { isStrictlyIncreasing } from '../helpers';
import { FAST_EXPIRIES, FAST_STRIKES, FAST_TENORS, HQ_EXPIRIES, HQ_STRIKES, HQ_TENORS, STANDARD_EXPIRIES, STANDARD_STRIKES, STANDARD_TENORS } from '../constants';
import { normalizeStrikeGrid } from '../format';
import type { GridType, OutputMode, Period, SamplingPreset, StrikeAxis, SurfaceType } from '../types';
import { localIsoDateInYears } from '../../../../lib/time';

/**
 * The sampling definition: where to evaluate σ (expiry / tenor / strike
 * grids, presets), the output mode and strike axis, slice coordinates and
 * the run options (max points, extrapolation, horizon trim, auto-run, cache).
 */
export function useSamplerConfig({
  surfaceType,
  selectedSurface,
  volSurfaces,
  volId,
}: {
  surfaceType: SurfaceType;
  selectedSurface: VolSurfaceSpec | null;
  volSurfaces: VolSurfaceSpec[];
  volId: string;
}) {
  const [outputMode, setOutputMode] = useState<OutputMode>('Cube');
  const [strikeAxis, setStrikeAxis] = useState<StrikeAxis>('AbsoluteStrike');
  const [expiryGridType, setExpiryGridType] = useState<GridType>('TenorGrid');
  const [samplingPreset, setSamplingPreset] = useState<SamplingPreset>('Standard');
  const [expiryTenors, setExpiryTenors] = useState<Period[]>(STANDARD_EXPIRIES);
  const [rangeEndDate, setRangeEndDate] = useState(() => localIsoDateInYears(5));
  const [rangeStepN, setRangeStepN] = useState(1);
  const [rangeStepUnit, setRangeStepUnit] = useState<TimeUnit>('Months');
  const [rangeBusinessOnly, setRangeBusinessOnly] = useState(false);
  const [tenorGrid, setTenorGrid] = useState<Period[]>(STANDARD_TENORS);
  const [strikeGrid, setStrikeGrid] = useState<number[]>(STANDARD_STRIKES);
  const [newExpiryN, setNewExpiryN] = useState(1);
  const [newExpiryUnit, setNewExpiryUnit] = useState<TimeUnit>('Years');
  const [newTenorN, setNewTenorN] = useState(5);
  const [newTenorUnit, setNewTenorUnit] = useState<TimeUnit>('Years');
  const [newStrike, setNewStrike] = useState(0);
  const [allowExtrapolation, setAllowExtrapolation] = useState(true);
  const [maxPoints, setMaxPoints] = useState(2000);
  const [sliceExpiryIndex, setSliceExpiryIndex] = useState(0);
  const [sliceTenorIndex, setSliceTenorIndex] = useState(0);
  const [sliceStrike, setSliceStrike] = useState(0);
  // Default ON so the term-structure plot renders for the shipped SABR
  // example out of the box. Without trim, sampling at the rightmost (expiry,
  // tenor) combos can roll past the curve's max time and the sampler returns
  // QuantLib's "1st leg: time (...) is past max curve time (...)" error.
  // Users can still turn it off via the checkbox to see the raw expiries.
  const [autoTrimHorizon, setAutoTrimHorizon] = useState(true);
  const [showAdvancedSlice, setShowAdvancedSlice] = useState(false);
  const [autoRun, setAutoRun] = useState(true);
  const [useCache, setUseCache] = useState(false);
  const [strikeGridTemplate, setStrikeGridTemplate] = useState<'custom' | 'normal' | 'lognormal'>('custom');

  const strikes = useMemo(
    () => strikeGrid.filter(v => Number.isFinite(v)).sort((a, b) => a - b),
    [strikeGrid]
  );
  const strikeGridError = useMemo(() => {
    if (strikeGrid.length === 0) return 'Provide at least one strike.';
    const finite = strikeGrid.filter(v => Number.isFinite(v));
    if (finite.length !== strikeGrid.length) return 'Strike grid has non-finite values.';
    if (surfaceType === 'EquityBlack' && finite.some(v => v <= 0)) return 'Equity strike grid must be strictly positive.';
    if (new Set(finite.map(v => v.toFixed(12))).size !== finite.length) return 'Strike grid has duplicate values.';
    const sorted = [...finite].sort((a, b) => a - b);
    if (!isStrictlyIncreasing(sorted)) return 'Strike grid must be strictly increasing.';
    return null;
  }, [strikeGrid, surfaceType]);
  const estimatedPoints = useMemo(() => {
    const surfaceForEstimate = volSurfaces.find(v => v.id === volId) || null;
    const nE = expiryGridType === 'TenorGrid' ? expiryTenors.length : 16;
    const nT = surfaceType === 'Swaption' ? Math.max(1, tenorGrid.length) : 1;
    const nS = Math.max(1, (surfaceType === 'Swaption' && surfaceForEstimate?.strikes?.length ? surfaceForEstimate.strikes.length : strikes.length));
    if (outputMode === 'Cube') return nE * nT * nS;
    if (outputMode === 'SmileSlice') return nS;
    if (outputMode === 'TermSlice') return nT;
    return nE;
  }, [expiryGridType, expiryTenors.length, surfaceType, tenorGrid.length, strikes.length, volSurfaces, volId, outputMode]);

  // Only a smile cube quoted as spreads from the ATM forward can be sampled on
  // the SpreadFromATM axis (the engine rejects it on absolute-strike surfaces).
  const spreadAxisSupported = surfaceType === 'Swaption'
    && selectedSurface?.base?.shape === 'SmileCube3D'
    && selectedSurface?.strike_kind !== 'Absolute';

  useEffect(() => {
    if (surfaceType === 'EquityBlack') {
      const preferredStrikes = normalizeStrikeGrid(
        (selectedSurface?.price_strikes && selectedSurface.price_strikes.length > 0)
          ? selectedSurface.price_strikes
          : ((selectedSurface?.strikes && selectedSurface.strikes.length > 0)
            ? selectedSurface.strikes
            : [80, 90, 100, 110, 120])
      );
      setStrikeGrid(preferredStrikes);
      if (samplingPreset === 'Fast' || samplingPreset === 'Standard' || samplingPreset === 'HQ') {
        setMaxPoints(samplingPreset === 'Fast' ? 1500 : samplingPreset === 'HQ' ? 30000 : 10000);
      }
      return;
    }
    if (samplingPreset === 'Fast') {
      setExpiryTenors(FAST_EXPIRIES);
      setTenorGrid(FAST_TENORS);
      setStrikeGrid(normalizeStrikeGrid(FAST_STRIKES));
      setMaxPoints(1500);
      return;
    }
    if (samplingPreset === 'HQ') {
      setExpiryTenors(HQ_EXPIRIES);
      setTenorGrid(HQ_TENORS);
      setStrikeGrid(normalizeStrikeGrid(HQ_STRIKES));
      setMaxPoints(30000);
      return;
    }
    setExpiryTenors(STANDARD_EXPIRIES);
    setTenorGrid(STANDARD_TENORS);
    setStrikeGrid(normalizeStrikeGrid(STANDARD_STRIKES));
    setMaxPoints(10000);
  }, [samplingPreset, surfaceType, selectedSurface?.id]);

  useEffect(() => {
    if (!spreadAxisSupported && strikeAxis === 'SpreadFromATM') {
      setStrikeAxis('AbsoluteStrike');
    }
  }, [spreadAxisSupported, strikeAxis]);

  // A spread-quoted smile cube samples on the SpreadFromATM axis by default
  // (its strikes are spreads); the user can still switch to absolute.
  useEffect(() => {
    if (spreadAxisSupported) setStrikeAxis('SpreadFromATM');
  }, [selectedSurface?.id, spreadAxisSupported]);

  return {
    outputMode, setOutputMode,
    strikeAxis, setStrikeAxis,
    expiryGridType, setExpiryGridType,
    samplingPreset, setSamplingPreset,
    expiryTenors, setExpiryTenors,
    rangeEndDate, setRangeEndDate,
    rangeStepN, setRangeStepN,
    rangeStepUnit, setRangeStepUnit,
    rangeBusinessOnly, setRangeBusinessOnly,
    tenorGrid, setTenorGrid,
    strikeGrid, setStrikeGrid,
    newExpiryN, setNewExpiryN,
    newExpiryUnit, setNewExpiryUnit,
    newTenorN, setNewTenorN,
    newTenorUnit, setNewTenorUnit,
    newStrike, setNewStrike,
    allowExtrapolation, setAllowExtrapolation,
    maxPoints, setMaxPoints,
    sliceExpiryIndex, setSliceExpiryIndex,
    sliceTenorIndex, setSliceTenorIndex,
    sliceStrike, setSliceStrike,
    autoTrimHorizon, setAutoTrimHorizon,
    showAdvancedSlice, setShowAdvancedSlice,
    autoRun, setAutoRun,
    useCache, setUseCache,
    strikeGridTemplate, setStrikeGridTemplate,
    strikes,
    strikeGridError,
    estimatedPoints,
    spreadAxisSupported,
  };
}

export type SamplerConfig = ReturnType<typeof useSamplerConfig>;
