// Reshape a flat SampleVolSurfaces result (vols indexed expiry x tenor x
// strike) into heatmap matrices and the long-format CSV.
import type { VolSurfaceSampleResult } from '../../../../lib/quantra-types';

export function toHeatmap(
  sample: VolSurfaceSampleResult,
  strikeIdx: number,
  strikeFallback: number[] = [],
  forceNoTenor: boolean = false
): { rows: string[]; cols: string[]; values: number[][] } {
  const nE = sample.n_expiries || sample.expiries?.length || 0;
  const nT = sample.n_tenors || sample.tenors?.length || (sample.n_tenors === 0 ? 0 : 1);
  const hasTenor = !forceNoTenor && nT > 0;
  const inferredNoTenorNS = !hasTenor && nE > 0 && (sample.vols?.length || 0) >= nE
    ? Math.max(1, Math.floor((sample.vols?.length || 0) / nE))
    : 0;
  const declaredNS = sample.n_strikes || sample.strikes?.length || 0;
  const nS = hasTenor
    ? (declaredNS || strikeFallback.length || 0)
    : (declaredNS > 1
      ? declaredNS
      : (strikeFallback.length > 1 ? strikeFallback.length : (inferredNoTenorNS || declaredNS || 0)));
  const vols = sample.vols || [];
  const rows = sample.expiries || [];
  const cols = (sample.tenors || []).map(t => `${t.n}${t.unit?.[0] || ''}`);
  const strikeAxis = sample.strikes?.length === nS ? sample.strikes : (strikeFallback.length === nS ? strikeFallback : Array.from({ length: nS }, (_, i) => i + 1));
  const effectiveNS = !hasTenor && strikeFallback.length > 1 && nE > 0 && (vols.length === nE * strikeFallback.length)
    ? strikeFallback.length
    : nS;

  const matrix = Array.from({ length: Math.max(nE, 1) }, () => Array.from({ length: Math.max(nT, 1) }, () => NaN));
  if (!hasTenor) {
    if (effectiveNS > 1) {
      const strikeCols = (strikeAxis.length === effectiveNS ? strikeAxis : strikeFallback).map(v => Number.isFinite(v) ? v.toFixed(6) : String(v));
      const strikeMatrix = Array.from({ length: Math.max(nE, 1) }, () => Array.from({ length: Math.max(effectiveNS, 1) }, () => NaN));
      for (let i = 0; i < nE; i += 1) {
        for (let k = 0; k < effectiveNS; k += 1) {
          const idx = i * effectiveNS + k;
          strikeMatrix[i][k] = vols[idx] ?? NaN;
        }
      }
      return { rows, cols: strikeCols, values: strikeMatrix };
    }
    for (let i = 0; i < nE; i += 1) {
      const idx = i * Math.max(nS, 1) + Math.min(strikeIdx, Math.max(nS - 1, 0));
      matrix[i][0] = vols[idx] ?? NaN;
    }
    return { rows, cols: ['—'], values: matrix };
  }
  for (let i = 0; i < nE; i += 1) {
    for (let j = 0; j < nT; j += 1) {
      const idx = (i * nT + j) * Math.max(nS, 1) + Math.min(strikeIdx, Math.max(nS - 1, 0));
      matrix[i][j] = vols[idx] ?? NaN;
    }
  }
  return { rows, cols, values: matrix };
}

export function toCsv(sample: VolSurfaceSampleResult): string {
  const nE = sample.n_expiries || sample.expiries?.length || 0;
  const nT = sample.n_tenors || sample.tenors?.length || (sample.n_tenors === 0 ? 0 : 1);
  const nS = sample.n_strikes || sample.strikes?.length || 0;
  const vols = sample.vols || [];
  const strikes = sample.strikes || [];
  const rows = ['expiry,tenor,strike,vol,atm,start,end'];
  const hasTenor = nT > 0;
  for (let i = 0; i < nE; i += 1) {
    for (let j = 0; j < Math.max(nT, 1); j += 1) {
      for (let k = 0; k < Math.max(nS, 1); k += 1) {
        const idx = hasTenor ? ((i * nT + j) * Math.max(nS, 1) + k) : (i * Math.max(nS, 1) + k);
        const expiry = sample.expiries?.[i] || '';
        const tenor = hasTenor ? `${sample.tenors?.[j]?.n ?? ''}${sample.tenors?.[j]?.unit?.[0] || ''}` : '';
        const strike = strikes[k] ?? '';
        const vol = vols[idx] ?? '';
        const atm = sample.atm_levels?.[hasTenor ? (i * nT + j) : i] ?? '';
        const start = sample.effective_swap_starts?.[hasTenor ? (i * nT + j) : i] ?? '';
        const end = sample.effective_swap_ends?.[hasTenor ? (i * nT + j) : i] ?? '';
        rows.push(`${expiry},${tenor},${strike},${vol},${atm},${start},${end}`);
      }
    }
  }
  return rows.join('\n');
}
