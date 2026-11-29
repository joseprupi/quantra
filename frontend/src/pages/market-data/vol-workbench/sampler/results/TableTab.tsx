import type { VolSurfaceSampleResult } from '../../../../../lib/quantra-types';
import type { SurfaceType } from '../../types';
import HeatmapTable from '../../viewers/HeatmapTable';
import { toCsv } from '../sampleTransforms';
import type { SampleViews } from '../useSampleViews';

/** The Table tab: the heatmap of the strike layer and the long-format CSV. */
export default function TableTab({
  sample,
  views,
  surfaceType,
  onCellClick,
}: {
  sample: VolSurfaceSampleResult;
  views: SampleViews;
  surfaceType: SurfaceType;
  onCellClick: (rowIdx: number, colIdx: number) => void;
}) {
  const { heatmap, displayUnits, probeExpiryIdx, probeTenorIdx, selectedStrikeIdx } = views;
  return (
    <div className="space-y-3">
      {heatmap && (
        <HeatmapTable
          rows={heatmap.rows}
          cols={heatmap.cols}
          values={heatmap.values}
          displayUnits={displayUnits}
          colAxisLabel={surfaceType === 'EquityBlack' ? 'Strike' : 'Tenor'}
          surfaceType={surfaceType}
          selectedRowIdx={probeExpiryIdx}
          selectedColIdx={surfaceType === 'EquityBlack' ? selectedStrikeIdx : probeTenorIdx}
          onCellClick={onCellClick}
        />
      )}
      <div className="flex gap-2">
        <button
          onClick={async () => {
            const text = toCsv(sample);
            await navigator.clipboard.writeText(text);
          }}
          className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken"
        >
          Copy CSV
        </button>
      </div>
      <pre className="p-3 bg-surface border border-line rounded-lg text-[11px] overflow-auto max-h-[420px]">{toCsv(sample)}</pre>
    </div>
  );
}
