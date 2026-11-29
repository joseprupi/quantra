import { useMemo, useState } from 'react';
import type { VolSurfaceSampleResult } from '../../../../../lib/quantra-types';
import { SmileChart } from '../../equity/charts';
import { expiryTimes, longDate } from '../../equity/expiryAxis';
import { directMap } from '../../equity/surfaceSlices';
import { formatStrikeAxisLabel, formatVolBoth } from '../../format';
import { absoluteAxes, sampleViewerGrid, spreadAxes, tenorAxes } from '../../swaption/cube/viewerGrid';
import type { DisplayUnits, StrikeAxis, SurfaceType } from '../../types';
import HeatmapTable from '../../viewers/HeatmapTable';
import SurfaceViewer, { type ViewerAxes } from '../../viewers/SurfaceViewer';
import { toHeatmap } from '../sampleTransforms';
import type { SampleViews } from '../useSampleViews';

const NO_FORWARDS = new Map<string, number>();

/**
 * The sampled grid in the workbench's one surface viewer (the same 3D /
 * heatmap, linked slices and controls as the pipeline's Surface step): at a
 * tenor across strikes, or across tenors when the sample has one strike.
 * A 1-D sample (a slice output mode) is drawn as a line.
 */
function SampledSurface({ sample, surfaceType, strikeAxis, asOfDate }: { sample: VolSurfaceSampleResult; surfaceType: SurfaceType; strikeAxis: StrikeAxis; asOfDate: string }) {
  const [tenorIdx, setTenorIdx] = useState(0);
  const [hide, setHide] = useState(false);
  const spread = strikeAxis === 'SpreadFromATM';
  const view = useMemo(() => sampleViewerGrid(sample, tenorIdx, spread), [sample, tenorIdx, spread]);
  const tenorLabels = (sample.tenors ?? []).map((t) => `${t.n}${({ 0: 'D', 5: 'M', 7: 'W', 8: 'Y' } as Record<number, string>)[t.unit as unknown as number] ?? String(t.unit)[0]}`);
  const axes = useMemo<ViewerAxes | null>(() => {
    if (!view) return null;
    if (view.mode === 'tenor') return tenorAxes(view.levels, formatStrikeAxisLabel(sample.strikes?.[0], strikeAxis, surfaceType));
    if (surfaceType === 'EquityBlack') {
      return { strikeTitle: 'Strike', strikeHover: 'K', levels: view.levels, atm: view.levels[Math.floor(view.levels.length / 2)] ?? 0, levelLabel: 'Strike', fmtLevel: (l) => `${l}`, map: directMap(view.levels), termTitle: (l) => `Term structure at strike ${l}` };
    }
    return spread ? spreadAxes(view.levels, tenorLabels[tenorIdx] ?? '') : absoluteAxes(view.levels, tenorLabels[tenorIdx] ?? '');
  }, [view, spread, surfaceType, tenorIdx]);
  const times = useMemo(() => (view ? expiryTimes(view.grid.expiries, [], sample.reference_date ?? asOfDate) : undefined), [view, sample, asOfDate]);
  if (!view || !axes) {
    // A slice output mode: one line (vols against the sampled axis).
    const vols = sample.vols ?? [];
    const x = (sample.n_strikes ?? 0) > 1 ? (sample.strikes ?? []) : (sample.expiries ?? []).map((_, i) => i);
    return (
      <SmileChart
        title={`Sampled slice (${vols.length} points)`}
        lines={[{ name: 'sampled vol', x, y: vols, color: '#2563eb', text: (sample.n_strikes ?? 0) > 1 ? undefined : (sample.expiries ?? []).map(longDate) }]}
        xTitle={(sample.n_strikes ?? 0) > 1 ? (spread ? 'Spread from ATM' : 'Strike') : 'Expiry'}
        uirevision={`sampled-slice|${vols.length}`}
      />
    );
  }
  return (
    <SurfaceViewer
      key={`${view.mode}|${tenorIdx}|${view.grid.expiries.length}|${view.grid.strikes.length}`}
      surface={view.grid}
      times={times}
      regions={null}
      forwards={NO_FORWARDS}
      hideExtrapolation={hide}
      onHideExtrapolation={setHide}
      axes={axes}
      testPrefix="sampler"
      noRegionNote="A sampled grid: no quotes on it, so no fitted region is marked (the pipeline's Surface step marks it from the cube)."
      controls={view.mode === 'strike' && tenorLabels.length > 1 ? (
        <label className="flex items-center gap-1 text-fg-secondary">Tenor
          <select className="text-xs border rounded px-1 py-0.5" value={tenorIdx} onChange={(e) => setTenorIdx(Number(e.target.value))} data-testid="sampler-tenor">
            {tenorLabels.map((t, j) => <option key={j} value={j}>{t}</option>)}
          </select>
        </label>
      ) : null}
    />
  );
}

/** The Sampler tab: strike / probe controls, heatmap (or small multiples), and the sampled surface in the shared viewer. */
export default function HeatmapTab({
  sample,
  views,
  surfaceType,
  strikeAxis,
  asOfDate,
  onCellClick,
}: {
  sample: VolSurfaceSampleResult;
  views: SampleViews;
  surfaceType: SurfaceType;
  strikeAxis: StrikeAxis;
  asOfDate: string;
  /** Heatmap cell click (moves the probe). */
  onCellClick: (rowIdx: number, colIdx: number) => void;
  /** Kept for the page's wiring; the shared viewer keeps its own slice selection. */
  onCubeProbeChange?: (expiryIdx: number, tenorIdx: number) => void;
  onEquityProbeChange?: (expiryIdx: number, strikeIdx: number) => void;
}) {
  const {
    heatmap,
    selectedStrikeIdx, setSelectedStrikeIdx,
    probeExpiryIdx, setProbeExpiryIdx,
    probeTenorIdx, setProbeTenorIdx,
    displayUnits, setDisplayUnits,
    showSmallMultiples, setShowSmallMultiples,
    sampleVolStats,
    smallMultiplesScale,
    smallMultiplesWindow,
    equityStrikeFallback,
  } = views;
  return (
    <div className="space-y-3">
      {heatmap && (
        <>
          <div className="flex items-center gap-3 flex-wrap">
            {surfaceType !== 'EquityBlack' && (
              <>
                <label className="text-xs text-fg-muted">Strike</label>
                <input type="range" min={0} max={Math.max((sample.strikes?.length || 1) - 1, 0)} value={selectedStrikeIdx} onChange={e => setSelectedStrikeIdx(Number(e.target.value))} />
                <span className="text-xs font-mono">{formatStrikeAxisLabel(sample.strikes?.[selectedStrikeIdx], strikeAxis, surfaceType)}</span>
              </>
            )}
            <label className="text-xs text-fg-muted">Probe expiry</label>
            <input type="range" min={0} max={Math.max((sample.n_expiries || 1) - 1, 0)} value={probeExpiryIdx} onChange={e => setProbeExpiryIdx(Number(e.target.value))} />
            {surfaceType !== 'EquityBlack' && (
              <>
                <label className="text-xs text-fg-muted">Probe tenor</label>
                <input type="range" min={0} max={Math.max((sample.n_tenors || 1) - 1, 0)} value={probeTenorIdx} onChange={e => setProbeTenorIdx(Number(e.target.value))} />
              </>
            )}
            <label className="text-xs text-fg-muted">Display units</label>
            <select
              className="px-2 py-1 text-xs border border-line-strong rounded-lg bg-surface-raised"
              value={displayUnits}
              onChange={e => setDisplayUnits(e.target.value as DisplayUnits)}
            >
              {surfaceType === 'EquityBlack' ? (
                <option value="pct">%</option>
              ) : (
                <option value="bps">bps</option>
              )}
              <option value="decimal">decimal</option>
            </select>
            <label className="text-xs text-fg-secondary flex items-center gap-2">
              <input type="checkbox" checked={showSmallMultiples} onChange={e => setShowSmallMultiples(e.target.checked)} />
              Small multiples
            </label>
          </div>
          {sampleVolStats && (
            <div className="text-xs text-fg-muted border border-line rounded-lg p-2 bg-surface">
              min: <span className="font-mono">{formatVolBoth(sampleVolStats.min, surfaceType)}</span>
              <span className="mx-2">|</span>
              max: <span className="font-mono">{formatVolBoth(sampleVolStats.max, surfaceType)}</span>
              <span className="mx-2">|</span>
              spread: <span className="font-mono">{surfaceType === 'EquityBlack' ? `${(sampleVolStats.spread * 100).toFixed(3)}%` : `${(sampleVolStats.spread * 10000).toFixed(1)} bps`}</span>
            </div>
          )}
          {!showSmallMultiples ? (
            <HeatmapTable
              rows={heatmap.rows}
              cols={heatmap.cols}
              values={heatmap.values}
              displayUnits={displayUnits}
              colAxisLabel={surfaceType === 'EquityBlack' ? 'Strike' : 'Tenor'}
              surfaceType={surfaceType}
              colorScale={smallMultiplesScale || undefined}
              selectedRowIdx={probeExpiryIdx}
              selectedColIdx={surfaceType === 'EquityBlack' ? selectedStrikeIdx : probeTenorIdx}
              onCellClick={onCellClick}
            />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {(sample.strikes || []).slice(smallMultiplesWindow.start, smallMultiplesWindow.end + 1).map((_, localIdx) => {
                const idx = localIdx + smallMultiplesWindow.start;
                const hm = toHeatmap(sample, idx, surfaceType === 'EquityBlack' ? equityStrikeFallback : [], surfaceType === 'EquityBlack');
                return (
                  <div key={idx} className="border border-line rounded-lg p-2">
                    <div className="text-xs font-mono mb-1">{formatStrikeAxisLabel(sample.strikes?.[idx], strikeAxis, surfaceType)}</div>
                    <HeatmapTable
                      rows={hm.rows}
                      cols={hm.cols}
                      values={hm.values}
                      displayUnits={displayUnits}
                      colAxisLabel={surfaceType === 'EquityBlack' ? 'Strike' : 'Tenor'}
                      surfaceType={surfaceType}
                      colorScale={smallMultiplesScale || undefined}
                      selectedRowIdx={probeExpiryIdx}
                      selectedColIdx={surfaceType === 'EquityBlack' ? selectedStrikeIdx : probeTenorIdx}
                      onCellClick={onCellClick}
                    />
                  </div>
                );
              })}
            </div>
          )}
          <SampledSurface sample={sample} surfaceType={surfaceType} strikeAxis={strikeAxis} asOfDate={asOfDate} />
          <p className="text-xs text-fg-muted">
            {surfaceType === 'EquityBlack'
              ? 'Click a heatmap cell to move the probe; hover the surface to preview the slices, click it to lock them.'
              : 'Click a heatmap cell to move the probe; hover the surface to preview the slices, click it to lock them.'}
          </p>
        </>
      )}
    </div>
  );
}
