import HeatmapTable from './HeatmapTable';

export default function DeltaHeatmap({ current, base }: { current: number[][]; base: number[][] }) {
  const delta = current.map((r, i) => r.map((v, j) => (v ?? 0) - (base[i]?.[j] ?? 0)));
  const flat = delta.flat().filter(v => Number.isFinite(v));
  const maxAbs = Math.max(...flat.map(v => Math.abs(v)));
  const meanAbs = flat.reduce((s, v) => s + Math.abs(v), 0) / Math.max(flat.length, 1);
  return (
    <div className="space-y-2">
      <div className="text-xs text-fg-muted">max abs diff: <span className="font-mono">{maxAbs.toFixed(6)} ({(maxAbs * 10000).toFixed(2)} bps)</span> | mean abs diff: <span className="font-mono">{meanAbs.toFixed(6)} ({(meanAbs * 10000).toFixed(2)} bps)</span></div>
      <HeatmapTable
        rows={delta.map((_, i) => String(i))}
        cols={delta[0]?.map((_, j) => String(j)) || []}
        values={delta}
        displayUnits="decimal"
        surfaceType="Swaption"
        colorMode="diverging"
        colorScale={{ min: -maxAbs, max: maxAbs }}
      />
    </div>
  );
}
