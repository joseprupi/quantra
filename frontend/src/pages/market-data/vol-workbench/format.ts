// Labels, unit conversions and small numeric helpers shared by the vol
// workbench components.
import type { DisplayUnits, Period, StrikeAxis, SurfaceType } from './types';

export function periodLabel(p: Period): string {
  const unit = p.unit === 'Months' ? 'M' : p.unit === 'Years' ? 'Y' : p.unit === 'Weeks' ? 'W' : 'D';
  return `${p.n}${unit}`;
}

/**
 * Format a wall-clock instant as a human relative time ("just now", "12s
 * ago", "3m ago", "1h ago"). Used by the workbench header status pill so
 * the user can tell, while in Edit mode, how stale the cached Sampler
 * view is. Pure function — caller is responsible for re-rendering.
 */
export function formatRelativeTime(thenMs: number, nowMs: number = Date.now()): string {
  const sec = Math.max(0, Math.floor((nowMs - thenMs) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

export function formatStrikeAxisLabel(v: number | undefined, axis: StrikeAxis, surfaceType: SurfaceType): string {
  if (v === undefined || !Number.isFinite(v)) return '—';
  if (surfaceType === 'EquityBlack') {
    return `K = ${v.toFixed(4)}`;
  }
  if (axis === 'SpreadFromATM') {
    const bp = v * 10000;
    return `Spread = ${bp >= 0 ? '+' : ''}${bp.toFixed(0)} bp`;
  }
  return `Strike = ${(v * 100).toFixed(3)}%`;
}

export function toDisplayVol(v: number, units: DisplayUnits): number {
  if (units === 'bps') return v * 10000;
  if (units === 'pct') return v * 100;
  return v;
}

export function formatVolBoth(v: number | undefined, surfaceType: SurfaceType): string {
  if (v === undefined || !Number.isFinite(v)) return '—';
  if (surfaceType === 'EquityBlack') {
    return `${(v * 100).toFixed(4)}% (${v.toFixed(6)})`;
  }
  return `${v.toFixed(6)} (${(v * 10000).toFixed(1)} bps)`;
}

export function atmHeatmapColor(value: number): string {
  // Diverging blue→white→red scale tuned for typical Normal vol ranges
  // (0bp → 300bp). Anything beyond clamps to the endpoints. Pure literal
  // numbers only; quote/NaN cells get no background (Matrix2DEditor handles
  // that path).
  if (!Number.isFinite(value)) return 'transparent';
  const lo = 0;
  const mid = 0.01;
  const hi = 0.03;
  const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
  if (value <= mid) {
    const t = clamp01((value - lo) / (mid - lo));
    const r = Math.round(99 + (255 - 99) * t);
    const g = Math.round(102 + (255 - 102) * t);
    const b = Math.round(241 + (255 - 241) * t);
    return `rgb(${r}, ${g}, ${b})`;
  }
  const t = clamp01((value - mid) / (hi - mid));
  const r = Math.round(255 + (220 - 255) * t);
  const g = Math.round(255 + (38 - 255) * t);
  const b = Math.round(255 + (38 - 255) * t);
  return `rgb(${r}, ${g}, ${b})`;
}

export function normalizeStrikeGrid(values: number[]): number[] {
  return Array.from(new Set(
    values
      .filter(v => Number.isFinite(v))
      .map(v => Number(v.toFixed(10)))
  )).sort((a, b) => a - b);
}

export function periodToYears(p: Period): number {
  switch (p.unit) {
    case 'Days': return p.n / 365;
    case 'Weeks': return (p.n * 7) / 365;
    case 'Months': return p.n / 12;
    case 'Years': return p.n;
    default: return p.n;
  }
}
