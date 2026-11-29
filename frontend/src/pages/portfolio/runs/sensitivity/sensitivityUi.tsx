// Charts of a sensitivity run, in the look of the Runs / P&L charts (Plotly,
// the portal's chart colours): a ladder per curve (one signed bar per pillar,
// pillars in maturity order) and a horizontal bar chart of deltas by bucket.
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG } from '../../../market-data/vol-workbench/plotRevision';
import { ACCENT_LIGHT, axis, baseLayout } from '../../../market-data/commodities/chartStyle';
import { unwrapResult } from '../../../../lib/api/apiError';
import { formatDelta, listSensitivities, pillarLabel, type SensitivityQuery, type SensitivityRow } from '../../../../lib/api/sensitivities';

/** Negative bars (the same light blue as the run summary charts). */
export const NEGATIVE = '#93c5fd';
export const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';

/** Rows per page when a tab reads every row of a grouping. */
export const ALL_ROWS_PAGE = 1000;
/** Never read more than this many rows for a chart. */
export const MAX_ROWS = 20_000;

export const barColor = (v: number) => (v < 0 ? NEGATIVE : ACCENT_LIGHT);

/** One curve's ladder: a signed bar per pillar, in the order given (maturity order). */
export const LadderChart = memo(function LadderChart({
  rows,
  curveKey,
  unit,
  height = 240,
}: {
  rows: SensitivityRow[];
  curveKey: string;
  unit: string;
  height?: number;
}) {
  const bars = useMemo(() => rows.filter(r => r.delta != null && Number.isFinite(r.delta)), [rows]);
  const data = useMemo(
    () => [
      {
        type: 'bar',
        x: bars.map(r => pillarLabel(r)),
        y: bars.map(r => r.delta as number),
        customdata: bars.map(r => [r.quote_label ?? '', r.trades ?? null]),
        marker: { color: bars.map(r => barColor(r.delta as number)) },
        hovertemplate: `%{x}<br>%{y:,.2f} ${unit}<br>%{customdata[0]}<br>%{customdata[1]} trades<extra></extra>`,
      },
    ],
    [bars, unit],
  );
  const layout = useMemo(
    () =>
      baseLayout(height, {
        uirevision: curveKey,
        showlegend: false,
        margin: { l: 64, r: 12, t: 8, b: 48 },
        xaxis: axis('Pillar', { type: 'category', tickangle: bars.length > 14 ? -45 : 0 }),
        yaxis: axis(`Delta (${unit})`, { tickformat: '~s', zeroline: true }),
      }),
    [height, curveKey, unit, bars.length],
  );
  if (!bars.length) return <p className="text-xs text-fg-muted">No delta on this curve.</p>;
  return (
    <div data-testid="ladder-chart" data-bars={bars.length} data-pillars={bars.map(r => pillarLabel(r)).join('|')}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
    </div>
  );
});

/** Horizontal bars of labelled deltas (largest in size first, the `max` largest). */
export const DeltaBars = memo(function DeltaBars({
  items,
  chartKey,
  unit,
  max = 25,
  testId,
}: {
  items: Array<{ label: string; delta: number | null }>;
  chartKey: string;
  unit: string;
  max?: number;
  testId?: string;
}) {
  const bars = useMemo(
    () =>
      items
        .filter((b): b is { label: string; delta: number } => b.delta != null && Number.isFinite(b.delta))
        .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
        .slice(0, max),
    [items, max],
  );
  const data = useMemo(
    () => [
      {
        type: 'bar',
        orientation: 'h',
        y: bars.map(b => b.label),
        x: bars.map(b => b.delta),
        marker: { color: bars.map(b => barColor(b.delta)) },
        hovertemplate: `%{y}<br>%{x:,.2f} ${unit}<extra></extra>`,
      },
    ],
    [bars, unit],
  );
  const layout = useMemo(
    () =>
      baseLayout(Math.max(140, 30 * bars.length + 60), {
        uirevision: chartKey,
        showlegend: false,
        margin: { l: 170, r: 16, t: 8, b: 40 },
        xaxis: axis(`Delta (${unit})`, { tickformat: '~s', zeroline: true }),
        yaxis: axis('', { type: 'category', automargin: true, autorange: 'reversed' }),
      }),
    [bars.length, chartKey, unit],
  );
  if (!bars.length) return <p className="text-xs text-fg-muted">No delta to chart.</p>;
  return (
    <div data-testid={testId} data-bars={bars.length}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
    </div>
  );
});

/** A signed delta, coloured by sign. */
export function Delta({ value, currency, testId }: { value: number | null | undefined; currency?: string | null; testId?: string }) {
  const cls = value == null ? 'text-fg-muted' : value < 0 ? 'text-info' : value > 0 ? 'text-fg' : 'text-fg-muted';
  return (
    <span className={`whitespace-nowrap font-mono tabular-nums ${cls}`} data-testid={testId}>
      {formatDelta(value)}
      {currency && value != null ? <span className="text-[11px] text-fg-muted"> {currency}</span> : null}
    </span>
  );
}

/**
 * Every row of a grouping (page by page, up to MAX_ROWS), re-read when
 * `reloadKey` changes. `truncated` when the cap stopped the reading.
 */
export function useAllSensitivityRows(runId: string, query: Omit<SensitivityQuery, 'limit' | 'offset'>, reloadKey: unknown, enabled = true) {
  const [rows, setRows] = useState<SensitivityRow[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [truncated, setTruncated] = useState(false);
  const key = JSON.stringify(query);
  const load = useCallback(async () => {
    const q = JSON.parse(key) as Omit<SensitivityQuery, 'limit' | 'offset'>;
    const out: SensitivityRow[] = [];
    for (let offset = 0; offset < MAX_ROWS; offset += ALL_ROWS_PAGE) {
      const page = unwrapResult(await listSensitivities(runId, { ...q, limit: ALL_ROWS_PAGE, offset }, { quiet: true }));
      out.push(...(page.items ?? []));
      if (!page.page?.has_more) return { rows: out, truncated: false };
    }
    return { rows: out, truncated: true };
  }, [runId, key]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    load()
      .then(res => {
        if (!live) return;
        setRows(res.rows);
        setTruncated(res.truncated);
        setError(null);
      })
      .catch(err => live && setError(err));
    return () => {
      live = false;
    };
  }, [load, reloadKey, enabled]);
  return { rows, error, truncated };
}
