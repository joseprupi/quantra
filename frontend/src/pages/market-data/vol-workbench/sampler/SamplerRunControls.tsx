import { formStyles } from '../../../../components/ui/formStyles';
import type { VolSurfaceSampleResult } from '../../../../lib/quantra-types';
import type { SurfaceType } from '../types';
import type { SamplerConfig } from './useSamplerConfig';

/**
 * Slice coordinates, max points, extrapolation and horizon trim, the point
 * count and quality checklist, the Sample button, auto-run and the cache.
 */
export default function SamplerRunControls({
  config,
  surfaceType,
  sample,
  sampleVolStats,
  loading,
  latencyMs,
  cacheHit,
  onSample,
  clearCache,
}: {
  config: SamplerConfig;
  surfaceType: SurfaceType;
  sample: VolSurfaceSampleResult | null;
  sampleVolStats: { min: number; max: number; spread: number } | null;
  loading: boolean;
  latencyMs: number | null;
  cacheHit: boolean;
  onSample: () => void;
  clearCache: () => void;
}) {
  const inputClass = formStyles.input;
  const labelClass = formStyles.label;
  const {
    outputMode,
    showAdvancedSlice, setShowAdvancedSlice,
    sliceExpiryIndex, setSliceExpiryIndex,
    sliceTenorIndex, setSliceTenorIndex,
    sliceStrike, setSliceStrike,
    maxPoints, setMaxPoints,
    allowExtrapolation, setAllowExtrapolation,
    autoTrimHorizon, setAutoTrimHorizon,
    estimatedPoints,
    expiryGridType,
    expiryTenors,
    tenorGrid,
    strikes,
    strikeGridError,
    autoRun, setAutoRun,
    useCache, setUseCache,
  } = config;
  return (
    <>
      {outputMode !== 'Cube' && (
        <label className="text-xs text-fg-secondary flex items-center gap-2">
          <input type="checkbox" checked={showAdvancedSlice} onChange={e => setShowAdvancedSlice(e.target.checked)} />
          Advanced slice coordinates
        </label>
      )}
      {outputMode !== 'Cube' && showAdvancedSlice && (
        <div className="grid grid-cols-3 gap-2">
          <div>
            <label className={labelClass}>slice_expiry_index</label>
            <input type="number" className={inputClass} value={sliceExpiryIndex} onChange={e => setSliceExpiryIndex(Number(e.target.value) || 0)} />
          </div>
          <div>
            <label className={labelClass}>slice_tenor_index</label>
            <input type="number" className={inputClass} value={sliceTenorIndex} onChange={e => setSliceTenorIndex(Number(e.target.value) || 0)} />
          </div>
          <div>
            <label className={labelClass}>slice_strike</label>
            <input type="number" className={inputClass} value={sliceStrike} onChange={e => setSliceStrike(Number(e.target.value) || 0)} />
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 items-end">
        <div>
          <label className={labelClass}>max_points</label>
          <input type="number" className={inputClass} value={maxPoints} onChange={e => setMaxPoints(Number(e.target.value) || 1000)} />
        </div>
        <label className="text-xs text-fg-secondary flex items-center gap-2"><input type="checkbox" checked={allowExtrapolation} onChange={e => setAllowExtrapolation(e.target.checked)} />allow extrapolation</label>
      </div>
      <label className="text-xs text-fg-secondary flex items-center gap-2">
        <input type="checkbox" checked={autoTrimHorizon} onChange={e => setAutoTrimHorizon(e.target.checked)} />
        Auto-trim to curve horizon (29.5Y cap)
      </label>

      <div className="text-xs text-fg-muted">
        Sampling points: <span className={estimatedPoints > maxPoints ? 'text-error font-semibold' : 'font-semibold'}>{estimatedPoints}</span>
        <span className="ml-2">({expiryGridType === 'TenorGrid' ? expiryTenors.length : 16} x {surfaceType === 'Swaption' ? tenorGrid.length : 1} x {strikes.length || 1})</span>
        {estimatedPoints < 200 ? <span className="text-warn"> - Surface may look blocky</span> : null}
      </div>
      <div className="text-xs text-fg-muted border border-line rounded-lg p-2 bg-surface">
        <div>Quality checklist</div>
        <div>points count: <span className="font-mono">{estimatedPoints}</span> {estimatedPoints < 100 ? <span className="text-warn"> - Grid too sparse; increase expiries/tenors/strikes.</span> : null}</div>
        <div>min/max vol: <span className="font-mono">{sampleVolStats ? `${sampleVolStats.min.toFixed(6)} / ${sampleVolStats.max.toFixed(6)}` : '—'}</span></div>
        <div>cube cardinality: <span className="font-mono">{sample ? `${(sample.n_expiries || 0) * (sample.n_tenors || 0) * (sample.n_strikes || 0)} vs ${(sample.vols || []).length}` : '—'}</span></div>
        <div>% missing/NaN: <span className="font-mono">{sample ? (() => {
          const vals = sample.vols || [];
          const miss = vals.filter(v => !Number.isFinite(v)).length;
          return `${((miss / Math.max(vals.length, 1)) * 100).toFixed(2)}%`;
        })() : '—'}</span></div>
      </div>

      <div className="flex items-center gap-3">
        <button
          disabled={loading || estimatedPoints > maxPoints || !!strikeGridError}
          onClick={onSample}
          className="px-4 py-2 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover disabled:opacity-60"
          title="Run the sampler with the current inputs and switch to the Sampler view."
        >
          Sample → Sampler
        </button>
        <label className="text-xs text-fg-secondary flex items-center gap-2">
          <input type="checkbox" checked={autoRun} onChange={e => setAutoRun(e.target.checked)} />
          Auto-run on change
        </label>
      </div>

      <div className="text-xs text-fg-muted">
        {latencyMs !== null && <span>Latency: {latencyMs.toFixed(1)}ms</span>}
        {cacheHit && <span className="ml-2 text-ok">served from cache</span>}
        <label className="ml-3 text-xs text-fg-secondary inline-flex items-center gap-2">
          <input type="checkbox" checked={useCache} onChange={e => setUseCache(e.target.checked)} />
          Use cache
        </label>
        <button
          type="button"
          onClick={clearCache}
          className="ml-3 px-2 py-1 border border-line-strong rounded text-xs hover:bg-surface-sunken"
        >
          Clear cache
        </button>
      </div>
    </>
  );
}
