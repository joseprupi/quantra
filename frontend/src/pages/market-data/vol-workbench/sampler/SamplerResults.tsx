import PanelPlaceholder from '../../../../components/ui/PanelPlaceholder';
import { entityUi, getInstructionText } from '../../../../components/ui/entityUi';
import type { VolSampler } from './useVolSampler';
import type { SampleViews } from './useSampleViews';
import type { SamplerConfig } from './useSamplerConfig';
import type { StrikeAxis, SurfaceType, Tab } from '../types';
import CompareTab from './results/CompareTab';
import DiagnosticsTab from './results/DiagnosticsTab';
import ExportTab from './results/ExportTab';
import HeatmapTab from './results/HeatmapTab';
import TableTab from './results/TableTab';

/**
 * The Sampler view: result tabs (Sampler heatmap + 3D, Table, Diagnostics,
 * Compare, Export) and Re-sample.
 */
export default function SamplerResults({
  sampler,
  views,
  config,
  surfaceType,
  strikeAxis,
  asOfDate,
  onCellClick,
  onCubeProbeChange,
  onEquityProbeChange,
}: {
  sampler: VolSampler;
  views: SampleViews;
  config: SamplerConfig;
  surfaceType: SurfaceType;
  strikeAxis: StrikeAxis;
  asOfDate: string;
  onCellClick: (rowIdx: number, colIdx: number) => void;
  onCubeProbeChange: (expiryIdx: number, tenorIdx: number) => void;
  onEquityProbeChange: (expiryIdx: number, strikeIdx: number) => void;
}) {
  const surfaceUi = entityUi.surface;
  const { tab, setTab, sample, loading, result, lastRequest, baseline, setBaseline } = sampler;
  const { estimatedPoints, maxPoints, strikeGridError } = config;
  return (
    <section className="bg-surface-raised border border-line rounded-xl p-4">
      <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
        <div className="flex gap-2">
          {(['heatmap', 'table', 'diagnostics', 'compare', 'export'] as Tab[]).map(t => (
            <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 text-xs rounded-lg border ${tab === t ? 'bg-accent text-accent-fg border-accent' : 'bg-surface-raised text-fg-secondary border-line-strong'}`}>
              {t === 'heatmap' ? 'Sampler' : t[0].toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
        <button
          type="button"
          disabled={loading || estimatedPoints > maxPoints || !!strikeGridError}
          onClick={() => { void sampler.sampleCurrent(); }}
          className="px-3 py-1.5 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken disabled:opacity-60"
          title="Re-run the sampler with the current inputs and sampling grid"
        >
          🔁 Re-sample
        </button>
      </div>

      {!sample && (
        <PanelPlaceholder
          compact
          icon={surfaceUi.icon}
          title="No sample yet"
          description={getInstructionText('the query', 'Sample')}
        />
      )}

      {sample && tab === 'heatmap' && (
        <HeatmapTab
          sample={sample}
          views={views}
          surfaceType={surfaceType}
          strikeAxis={strikeAxis}
          asOfDate={asOfDate}
          onCellClick={onCellClick}
          onCubeProbeChange={onCubeProbeChange}
          onEquityProbeChange={onEquityProbeChange}
        />
      )}

      {sample && tab === 'table' && (
        <TableTab sample={sample} views={views} surfaceType={surfaceType} onCellClick={onCellClick} />
      )}

      {sample && tab === 'diagnostics' && (
        <DiagnosticsTab sample={sample} views={views} />
      )}

      {sample && tab === 'compare' && (
        <CompareTab sample={sample} views={views} baseline={baseline} setBaseline={setBaseline} />
      )}

      {sample && tab === 'export' && (
        <ExportTab sample={sample} result={result} lastRequest={lastRequest} views={views} config={config} />
      )}
    </section>
  );
}
