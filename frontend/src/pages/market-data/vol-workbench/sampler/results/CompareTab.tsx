import type { VolSurfaceSampleResult } from '../../../../../lib/quantra-types';
import DeltaHeatmap from '../../viewers/DeltaHeatmap';
import type { SampleViews } from '../useSampleViews';

/** The Compare tab: set a baseline, then the delta heatmap against it. */
export default function CompareTab({
  sample,
  views,
  baseline,
  setBaseline,
}: {
  sample: VolSurfaceSampleResult;
  views: SampleViews;
  baseline: VolSurfaceSampleResult | null;
  setBaseline: (baseline: VolSurfaceSampleResult | null) => void;
}) {
  const { canCompare, heatmap, baselineHeatmap } = views;
  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <button onClick={() => setBaseline(sample)} className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken">Set current as baseline</button>
      </div>
      {!baseline && <p className="text-xs text-fg-muted">Set a baseline, then sample again to see delta heatmap.</p>}
      {baseline && !canCompare && <p className="text-xs text-error">Baseline/current dimensions differ; cannot compare heatmap.</p>}
      {baseline && canCompare && heatmap && baselineHeatmap && (
        <DeltaHeatmap current={heatmap.values} base={baselineHeatmap.values} />
      )}
    </div>
  );
}
