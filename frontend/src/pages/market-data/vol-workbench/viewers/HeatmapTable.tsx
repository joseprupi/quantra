import { useMemo } from 'react';
import { formatVolBoth, toDisplayVol } from '../format';
import type { DisplayUnits, SurfaceType } from '../types';

export default function HeatmapTable({
  rows,
  cols,
  values,
  displayUnits,
  surfaceType,
  colAxisLabel = 'Tenor',
  colorScale,
  colorMode = 'sequential',
  selectedRowIdx,
  selectedColIdx,
  onCellClick,
}: {
  rows: string[];
  cols: string[];
  values: number[][];
  displayUnits: DisplayUnits;
  surfaceType: SurfaceType;
  colAxisLabel?: string;
  colorScale?: { min: number; max: number };
  colorMode?: 'sequential' | 'diverging';
  selectedRowIdx?: number;
  selectedColIdx?: number;
  onCellClick?: (rowIdx: number, colIdx: number) => void;
}) {
  const [min, max] = useMemo(() => {
    if (colorScale) return [colorScale.min, colorScale.max] as const;
    const flat = values.flat().filter(v => Number.isFinite(v));
    if (!flat.length) return [0, 1] as const;
    return [Math.min(...flat), Math.max(...flat)] as const;
  }, [values, colorScale]);
  const span = max - min || 1;
  const bucketColors = colorMode === 'diverging'
    ? ['#053061', '#2166ac', '#4393c3', '#92c5de', '#d1e5f0', '#f7f7f7', '#fddbc7', '#f4a582', '#d6604d', '#b2182b', '#67001f']
    : ['#f7fbff', '#e3eef9', '#cfe1f2', '#b8d2ea', '#98bddd', '#74a4cf', '#4e87bf', '#2f6ca9', '#1e528f', '#103b73', '#08285a'];
  return (
    <div className="overflow-auto border border-line rounded-lg">
      <table className="text-xs w-full">
        <thead className="bg-surface">
          <tr>
            <th className="px-2 py-1 text-left">Expiry \ {colAxisLabel}</th>
            {cols.map((c, i) => <th key={i} className="px-2 py-1 text-right">{c}</th>)}
          </tr>
        </thead>
        <tbody>
          {values.map((row, i) => (
            <tr key={i} className="border-t border-line-subtle">
              <td className="px-2 py-1">{rows[i] || i}</td>
              {row.map((v, j) => {
                const t = Number.isFinite(v)
                  ? (colorMode === 'diverging' ? ((v + Math.max(Math.abs(min), Math.abs(max))) / (2 * Math.max(Math.abs(min), Math.abs(max)) || 1)) : (v - min) / span)
                  : 0;
                const bucket = Math.max(0, Math.min(Math.round(t * (bucketColors.length - 1)), bucketColors.length - 1));
                const bg = Number.isFinite(v) ? bucketColors[bucket] : '#f5f5f5';
                const textColor = bucket >= 6 ? '#ffffff' : '#0f172a';
                const selected = selectedRowIdx === i && selectedColIdx === j;
                return (
                  <td
                    key={j}
                    className={`px-2 py-1 text-right font-mono cursor-pointer ${selected ? 'ring-2 ring-[#2563eb] ring-inset font-semibold' : ''}`}
                    style={{ backgroundColor: bg, color: textColor }}
                    onClick={() => onCellClick?.(i, j)}
                    title={Number.isFinite(v) ? `vol: ${formatVolBoth(v, surfaceType)}` : '—'}
                  >
                    {Number.isFinite(v) ? toDisplayVol(v, displayUnits).toFixed(displayUnits === 'bps' ? 2 : displayUnits === 'pct' ? 4 : 6) : '—'}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
