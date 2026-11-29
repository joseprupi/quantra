import type { SampleVolSurfacesResponse, VolSurfaceSampleResult } from '../../../../../lib/quantra-types';
import { downloadFile } from '../../download';
import { toCsv } from '../sampleTransforms';
import type { SampleViews } from '../useSampleViews';
import type { SamplerConfig } from '../useSamplerConfig';

/** The Export tab: JSON / CSV downloads and the last request + result. */
export default function ExportTab({
  sample,
  result,
  lastRequest,
  views,
  config,
}: {
  sample: VolSurfaceSampleResult;
  result: SampleVolSurfacesResponse | null;
  lastRequest: any;
  views: SampleViews;
  config: SamplerConfig;
}) {
  const { heatmap, unifiedSlice, sliceMode, displayUnits, selectedStrikeIdx, probeExpiryIdx, probeTenorIdx } = views;
  const { outputMode, strikeAxis, samplingPreset } = config;
  const exportJson = () => {
    if (!result) return;
    const payload = {
      request: lastRequest,
      response: result,
      ui: {
        outputMode,
        sliceMode,
        strikeAxis,
        displayUnits,
        selectedStrikeIdx,
        probeExpiryIdx,
        probeTenorIdx,
        samplingPreset,
      },
    };
    downloadFile(JSON.stringify(payload, null, 2), 'application/json', `vol-sample-${Date.now()}.json`);
  };

  const exportCsv = () => {
    if (!sample) return;
    downloadFile(toCsv(sample), 'text/csv', `vol-sample-${Date.now()}.csv`);
  };
  const exportStrikeLayerCsv = () => {
    if (!sample || !heatmap) return;
    const rows = ['expiry,tenor,vol'];
    for (let i = 0; i < heatmap.rows.length; i += 1) {
      for (let j = 0; j < heatmap.cols.length; j += 1) {
        const v = heatmap.values[i]?.[j];
        if (Number.isFinite(v)) rows.push(`${heatmap.rows[i]},${heatmap.cols[j]},${v}`);
      }
    }
    downloadFile(rows.join('\n'), 'text/csv', `vol-strike-layer-${Date.now()}.csv`);
  };
  const exportSliceCsv = () => {
    const rows = ['x,vol'];
    unifiedSlice.x.forEach((x, i) => rows.push(`${x},${unifiedSlice.y[i] ?? ''}`));
    downloadFile(rows.join('\n'), 'text/csv', `vol-slice-${Date.now()}.csv`);
  };

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <button onClick={exportJson} className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken">Export JSON</button>
        <button onClick={exportCsv} className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken">Export CSV</button>
        <button onClick={exportStrikeLayerCsv} className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken">Export strike layer CSV</button>
        <button onClick={exportSliceCsv} className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken">Export slice CSV</button>
      </div>
      {lastRequest && (
        <pre className="p-3 bg-surface border border-line rounded-lg text-[11px] overflow-auto max-h-[220px]">{JSON.stringify(lastRequest, null, 2)}</pre>
      )}
      <pre className="p-3 bg-surface border border-line rounded-lg text-[11px] overflow-auto max-h-[350px]">{JSON.stringify(sample, null, 2)}</pre>
    </div>
  );
}
