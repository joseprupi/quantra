import { useEffect, useMemo, useState } from 'react';
import type { VolSurfaceSampleResult } from '../../../../lib/quantra-types';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import { buildCubeGeometry } from '../helpers';
import { formatStrikeAxisLabel, normalizeStrikeGrid } from '../format';
import type { DisplayUnits, SliceMode, StrikeAxis, SurfaceType } from '../types';
import { toHeatmap } from './sampleTransforms';

/**
 * How the sampled cube is looked at: the strike layer, the probe cell, the
 * slice mode, display units and small multiples; and everything derived from
 * the sample for the result tabs (heatmaps, slice, stats, 3D geometry).
 */
export function useSampleViews({
  asOfDate,
  sample,
  baseline,
  lastRequest,
  selectedSurface,
  surfaceType,
  strikes,
  strikeAxis,
}: {
  asOfDate: string;
  sample: VolSurfaceSampleResult | null;
  baseline: VolSurfaceSampleResult | null;
  lastRequest: any;
  selectedSurface: VolSurfaceSpec | null;
  surfaceType: SurfaceType;
  /** The sampling strike grid (sorted). */
  strikes: number[];
  strikeAxis: StrikeAxis;
}) {
  const [probeExpiryIdx, setProbeExpiryIdx] = useState(0);
  const [probeTenorIdx, setProbeTenorIdx] = useState(0);
  const [sliceMode, setSliceMode] = useState<SliceMode>('Smile');
  const [lockSliceRangeToGlobal, setLockSliceRangeToGlobal] = useState(false);
  const [selectedStrikeIdx, setSelectedStrikeIdx] = useState(0);
  const [showSmallMultiples, setShowSmallMultiples] = useState(false);
  const [displayUnits, setDisplayUnits] = useState<DisplayUnits>('bps');

  useEffect(() => {
    setDisplayUnits(prev => {
      if (surfaceType === 'EquityBlack') {
        return prev === 'bps' ? 'pct' : prev;
      }
      return prev === 'pct' ? 'bps' : prev;
    });
  }, [surfaceType]);

  const equityStrikeFallback = useMemo(() => {
    if (selectedSurface?.price_strikes && selectedSurface.price_strikes.length > 1) {
      return normalizeStrikeGrid(selectedSurface.price_strikes);
    }
    if (selectedSurface?.strikes && selectedSurface.strikes.length > 1) {
      return normalizeStrikeGrid(selectedSurface.strikes);
    }
    const reqStrikes = (lastRequest as any)?.queries?.[0]?.strike_grid?.strikes;
    if (Array.isArray(reqStrikes) && reqStrikes.length > 1) {
      return normalizeStrikeGrid(reqStrikes.filter((v: any) => Number.isFinite(v)).map((v: any) => Number(v)));
    }
    if (surfaceType === 'EquityBlack' && strikes.length > 1) {
      return normalizeStrikeGrid(strikes);
    }
    if (surfaceType === 'EquityBlack') {
      return [80, 90, 100, 110, 120];
    }
    return [];
  }, [selectedSurface?.id, selectedSurface?.price_strikes, selectedSurface?.strikes, lastRequest, surfaceType, strikes]);
  const heatmap = sample ? toHeatmap(
    sample,
    surfaceType === 'EquityBlack' ? 0 : selectedStrikeIdx,
    surfaceType === 'EquityBlack' ? equityStrikeFallback : [],
    surfaceType === 'EquityBlack'
  ) : null;
  const baselineHeatmap = baseline ? toHeatmap(
    baseline,
    surfaceType === 'EquityBlack' ? 0 : selectedStrikeIdx,
    surfaceType === 'EquityBlack' ? equityStrikeFallback : [],
    surfaceType === 'EquityBlack'
  ) : null;
  const canCompare = !!heatmap && !!baselineHeatmap
    && heatmap.rows.length === baselineHeatmap.rows.length
    && heatmap.cols.length === baselineHeatmap.cols.length;
  const sampleVolStats = useMemo(() => {
    const vals = (sample?.vols || []).filter((v): v is number => Number.isFinite(v));
    if (vals.length === 0) return null;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    return { min, max, spread: max - min };
  }, [sample]);
  const smallMultiplesWindow = useMemo(() => {
    if (!sample || !sample.strikes?.length) return { start: 0, end: 0 };
    const total = sample.strikes.length;
    const half = 5;
    let start = Math.max(0, selectedStrikeIdx - half);
    let end = Math.min(total - 1, selectedStrikeIdx + half);
    const need = Math.min(11, total);
    while ((end - start + 1) < need && start > 0) start -= 1;
    while ((end - start + 1) < need && end < total - 1) end += 1;
    return { start, end };
  }, [sample?.strikes?.length, selectedStrikeIdx]);
  const smallMultiplesScale = useMemo(() => {
    if (!sample || !showSmallMultiples) return null;
    const vals: number[] = [];
    for (let idx = smallMultiplesWindow.start; idx <= smallMultiplesWindow.end; idx += 1) {
      const hm = toHeatmap(sample, idx, surfaceType === 'EquityBlack' ? equityStrikeFallback : [], surfaceType === 'EquityBlack');
      hm.values.forEach(r => r.forEach(v => { if (Number.isFinite(v)) vals.push(v); }));
    }
    if (vals.length === 0) return null;
    return { min: Math.min(...vals), max: Math.max(...vals) };
  }, [sample, showSmallMultiples, smallMultiplesWindow.start, smallMultiplesWindow.end]);
  const cubeGeometry = useMemo(() => {
    if (!sample) return null;
    return buildCubeGeometry(sample, selectedStrikeIdx, displayUnits, asOfDate);
  }, [sample, selectedStrikeIdx, displayUnits, asOfDate]);
  const unifiedSlice = useMemo(() => {
    if (!sample) return { title: 'No slice', x: [] as string[], y: [] as number[] };
    const nE = sample.n_expiries || sample.expiries?.length || 0;
    const nT = sample.n_tenors || sample.tenors?.length || 0;
    const nS = sample.n_strikes || sample.strikes?.length || 0;
    const vols = sample.vols || [];
    const hasTenor = surfaceType !== 'EquityBlack' && nT > 0;
    const nTEff = hasTenor ? nT : 1;
    const clampE = Math.max(0, Math.min(probeExpiryIdx, Math.max(nE - 1, 0)));
    const clampT = Math.max(0, Math.min(probeTenorIdx, Math.max(nT - 1, 0)));
    const clampK = Math.max(0, Math.min(selectedStrikeIdx, Math.max(nS - 1, 0)));
    if (nE === 0 || nS === 0) return { title: 'No slice', x: [] as string[], y: [] as number[] };

    if (sliceMode === 'Smile') {
      const x = (sample.strikes || []).map(v => strikeAxis === 'SpreadFromATM' ? `${(v * 10000).toFixed(1)} bp` : v.toFixed(6));
      const y = Array.from({ length: nS }, (_, k) =>
        hasTenor ? (vols[(clampE * nT + clampT) * nS + k] ?? NaN) : (vols[clampE * nS + k] ?? NaN)
      );
      const expiryLbl = sample.expiries?.[clampE] || String(clampE);
      const tenorLbl = hasTenor
        ? (sample.tenors?.[clampT] ? `${sample.tenors[clampT].n}${sample.tenors[clampT].unit?.[0] || ''}` : String(clampT))
        : null;
      return { title: tenorLbl ? `Smile @ expiry=${expiryLbl} tenor=${tenorLbl}` : `Smile @ expiry=${expiryLbl}`, x, y };
    }
    if (sliceMode === 'Term') {
      if (hasTenor) {
        const x = (sample.tenors || []).map(t => `${t.n}${t.unit?.[0] || ''}`);
        const y = Array.from({ length: nT }, (_, j) => vols[(clampE * nT + j) * nS + clampK] ?? NaN);
        const expiryLbl = sample.expiries?.[clampE] || String(clampE);
        return { title: `Term slice @ expiry=${expiryLbl}, strike=${formatStrikeAxisLabel(sample.strikes?.[clampK], strikeAxis, surfaceType)}`, x, y };
      }
      const x = sample.expiries || [];
      const y = Array.from({ length: nE }, (_, i) => vols[i * nS + clampK] ?? NaN);
      return { title: `Term structure @ strike=${formatStrikeAxisLabel(sample.strikes?.[clampK], strikeAxis, surfaceType)}`, x, y };
    }
    const x = sample.expiries || [];
    const y = Array.from({ length: nE }, (_, i) =>
      hasTenor ? (vols[(i * nTEff + clampT) * nS + clampK] ?? NaN) : (vols[i * nS + clampK] ?? NaN)
    );
    const tenorLbl = sample.tenors?.[clampT] ? `${sample.tenors[clampT].n}${sample.tenors[clampT].unit?.[0] || ''}` : String(clampT);
    return {
      title: hasTenor
        ? `Expiry slice @ tenor=${tenorLbl}, strike=${formatStrikeAxisLabel(sample.strikes?.[clampK], strikeAxis, surfaceType)}`
        : `Expiry profile @ strike=${formatStrikeAxisLabel(sample.strikes?.[clampK], strikeAxis, surfaceType)}`,
      x,
      y,
    };
  }, [sample, sliceMode, probeExpiryIdx, probeTenorIdx, selectedStrikeIdx, strikeAxis, surfaceType]);
  const sliceStats = useMemo(() => {
    const vals = unifiedSlice.y.filter((v): v is number => Number.isFinite(v));
    if (vals.length === 0) return null;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    return { min, max, spread: max - min };
  }, [unifiedSlice]);

  return {
    probeExpiryIdx, setProbeExpiryIdx,
    probeTenorIdx, setProbeTenorIdx,
    sliceMode, setSliceMode,
    lockSliceRangeToGlobal, setLockSliceRangeToGlobal,
    selectedStrikeIdx, setSelectedStrikeIdx,
    showSmallMultiples, setShowSmallMultiples,
    displayUnits, setDisplayUnits,
    equityStrikeFallback,
    heatmap,
    baselineHeatmap,
    canCompare,
    sampleVolStats,
    smallMultiplesWindow,
    smallMultiplesScale,
    cubeGeometry,
    unifiedSlice,
    sliceStats,
  };
}

export type SampleViews = ReturnType<typeof useSampleViews>;
