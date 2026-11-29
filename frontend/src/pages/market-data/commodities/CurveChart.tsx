// The built strip: one mark per live month at its last trade date, coloured
// and shaped by how the month was obtained, average quotes drawn as
// horizontal segments over the months they read (quoted solid, repriced
// dotted), and, when the quotes leave months open, both rules overlaid.
// Plotly keeps the user's zoom while the curve is edited (uirevision = the
// curve, not the build).
import { memo, useMemo } from 'react';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG } from '../../market-data/vol-workbench/plotRevision';
import { MONTH_SOURCES, type CommodityCurveBuildResponse, type MonthSource, type ReportMonth3 } from '../../../lib/api/commodities';
import type { RuleOption } from './useLiveBuild';
import { ACCENT, BASE_COLOR, BASIS_BAR_COLOR, MUTED, RULE_COLORS, SOURCE_STYLE, STALE_OPACITY, axis, baseLayout } from './chartStyle';
import type { AverageRow } from './curveForm';
import { periodLabel } from './curveForm';

function shiftIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface AverageSegment {
  index: number;
  label: string;
  x0: string;
  x1: string;
  quoted: number;
  repriced?: number;
  difference?: number;
  status?: string;
}

/** Points per source (month → last trade date). */
export function strip(result: CommodityCurveBuildResponse): Array<{ month: string; date: string; price: number; source: MonthSource }> {
  const dates = new Map(result.contract.months.map(m => [m.month, m.last_trade_date]));
  return (result.report.months ?? [])
    .filter(m => dates.has(m.month))
    .map(m => ({ month: m.month, date: dates.get(m.month)!, price: m.price, source: (MONTH_SOURCES as readonly string[]).includes(m.source) ? (m.source as MonthSource) : 'Interpolated' }));
}

/** A basis contract's base price and basis per month, at the month's last trade date (empty for a plain contract). */
export function basisStrip(result: CommodityCurveBuildResponse): Array<{ month: string; date: string; base: number; basis: number }> {
  const dates = new Map(result.contract.months.map(m => [m.month, m.last_trade_date]));
  return ((result.report.months ?? []) as ReportMonth3[])
    .filter(m => dates.has(m.month) && typeof m.base_price === 'number')
    .map(m => ({ month: m.month, date: dates.get(m.month)!, base: m.base_price as number, basis: typeof m.basis === 'number' ? m.basis : m.price - (m.base_price as number) }));
}

/** Average quotes as segments over the last trade dates of the months they read (from the report's weights). */
export function averageSegments(result: CommodityCurveBuildResponse, rows: AverageRow[]): AverageSegment[] {
  const dates = new Map(result.contract.months.map(m => [m.month, m.last_trade_date]));
  const out: AverageSegment[] = [];
  (result.report.average_quotes ?? []).forEach((q, i) => {
    const read = (q.weights ?? []).filter(w => Math.abs(w.weight) > 0).map(w => (w.month ? dates.get(w.month) : undefined)).filter((d): d is string => !!d).sort();
    if (read.length === 0) return;
    const quoted = q.repriced - q.difference;
    out.push({ index: i, label: rows[i] ? periodLabel(rows[i]) : `#${i + 1}`, x0: read[0], x1: read[read.length - 1], quoted, repriced: q.repriced, difference: q.difference, status: q.status });
  });
  return out;
}

function CurveChartImpl({
  result,
  averages,
  stale,
  ruleOptions,
  revision,
  unit,
  currency,
  baseName,
}: {
  result: CommodityCurveBuildResponse;
  averages: AverageRow[];
  stale: boolean;
  ruleOptions: RuleOption[] | null;
  /** Keeps zoom while the same curve is edited. */
  revision: string;
  unit?: string;
  currency?: string;
  /** The base contract's name (a basis contract). */
  baseName?: string;
}) {
  const points = useMemo(() => strip(result), [result]);
  const basis = useMemo(() => basisStrip(result), [result]);
  const segments = useMemo(() => averageSegments(result, averages), [result, averages]);
  const priceUnit = [currency, unit ? `/${unit}` : ''].join('').trim();

  const data = useMemo(() => {
    const opacity = stale ? STALE_OPACITY : 1;
    const traces: Array<Record<string, unknown>> = [
      {
        type: 'scatter',
        mode: 'lines',
        name: 'Strip',
        x: points.map(p => p.date),
        y: points.map(p => p.price),
        line: { color: MUTED, width: 1 },
        opacity,
        hoverinfo: 'skip',
        showlegend: false,
      },
    ];
    if (basis.length) {
      traces.push({
        type: 'bar',
        name: 'Basis (this − base)',
        x: basis.map(b => b.date),
        y: basis.map(b => b.basis),
        yaxis: 'y2',
        customdata: basis.map(b => b.month),
        textposition: 'none',
        opacity,
        marker: { color: BASIS_BAR_COLOR, line: { color: SOURCE_STYLE.Basis.color, width: 1 } },
        width: 1000 * 60 * 60 * 24 * 7,
        hovertemplate: '%{customdata} basis %{y:.4f}<extra></extra>',
      });
      traces.push({
        type: 'scatter',
        mode: 'lines+markers',
        name: `Base${baseName ? ` (${baseName})` : ''}`,
        x: basis.map(b => b.date),
        y: basis.map(b => b.base),
        text: basis.map(b => b.month),
        opacity,
        line: { color: BASE_COLOR, width: 1.5, dash: 'dot' },
        marker: { color: BASE_COLOR, size: 5 },
        hovertemplate: '%{text} base price %{y:.4f}<extra></extra>',
      });
    }
    for (const source of MONTH_SOURCES) {
      const sel = points.filter(p => p.source === source);
      if (sel.length === 0) continue;
      const s = SOURCE_STYLE[source];
      traces.push({
        type: 'scatter',
        mode: 'markers',
        name: s.label,
        x: sel.map(p => p.date),
        y: sel.map(p => p.price),
        text: sel.map(p => p.month),
        opacity,
        marker: { color: s.color, symbol: s.symbol, size: 9, line: { color: s.color, width: 1.5 } },
        hovertemplate: `%{text} · ${s.label}<br>last trade %{x|%Y-%m-%d}<br>%{y:.4f}<extra></extra>`,
      });
    }
    segments.forEach((seg, k) => {
      // A quote reading one month is drawn as a short bar centred on that month.
      const x = seg.x0 === seg.x1 ? [shiftIso(seg.x0, -6), shiftIso(seg.x0, 6)] : [seg.x0, seg.x1];
      traces.push({
        type: 'scatter',
        mode: 'lines',
        name: 'Average quote (quoted)',
        legendgroup: 'avg-quoted',
        showlegend: k === 0,
        x,
        y: [seg.quoted, seg.quoted],
        opacity,
        line: { color: ACCENT, width: 4 },
        hovertemplate: `${seg.label}: quoted ${seg.quoted.toFixed(4)}<br>repriced ${seg.repriced?.toFixed(4) ?? '—'}<br>difference ${seg.difference?.toExponential(2) ?? '—'}${seg.status === 'Redundant' ? '<br>redundant' : ''}<extra></extra>`,
      });
      if (seg.repriced !== undefined) {
        traces.push({
          type: 'scatter',
          mode: 'lines',
          name: 'Average quote (repriced)',
          legendgroup: 'avg-repriced',
          showlegend: k === 0,
          x,
          y: [seg.repriced, seg.repriced],
          opacity,
          line: { color: '#f4f7fc', width: 1.5, dash: 'dot' },
          hoverinfo: 'skip',
        });
      }
    });
    for (const option of ruleOptions ?? []) {
      if (!option.result) continue;
      const alt = strip(option.result);
      traces.push({
        type: 'scatter',
        mode: 'lines+markers',
        name: `Rule ${option.rule}`,
        x: alt.map(p => p.date),
        y: alt.map(p => p.price),
        text: alt.map(p => `${p.month} · ${p.source}`),
        line: { color: RULE_COLORS[option.rule], width: 2, dash: option.rule === 'Flat' ? 'dash' : 'dashdot' },
        marker: { color: RULE_COLORS[option.rule], size: 6 },
        hovertemplate: `${option.rule}: %{text}<br>%{y:.4f}<extra></extra>`,
      });
    }
    return traces;
  }, [points, basis, baseName, segments, ruleOptions, stale]);

  const layout = useMemo(
    () =>
      baseLayout(340, {
        uirevision: revision,
        xaxis: axis('Last trade date', { type: 'date' }),
        yaxis: axis(priceUnit ? `Price (${priceUnit})` : 'Price'),
        ...(basis.length ? { yaxis2: axis('Basis', { overlaying: 'y', side: 'right', showgrid: false, zeroline: true }), margin: { l: 56, r: 56, t: 12, b: 44 }, barmode: 'overlay' } : {}),
      }),
    [revision, priceUnit, basis.length],
  );

  return (
    <div data-testid="commodity-curve-chart" data-stale={stale ? 'yes' : 'no'} data-uirevision={revision} data-points={points.length} data-segments={segments.length} data-overlays={(ruleOptions ?? []).filter(o => o.result).length} data-basis-months={basis.length}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
    </div>
  );
}

export const CurveChart = memo(CurveChartImpl);
export default CurveChart;
