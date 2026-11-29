// A spot build: one mark per point at its date, coloured and shaped by how
// the point was obtained (Quoted, Solved, Assumed, Interpolated,
// Extrapolated), the line the spot's own interpolation draws through the
// built points, the average quotes as horizontal segments over the days they
// read (quoted solid, repriced dotted) and, when the quotes leave points open,
// both rules overlaid. Zoom is kept while the same spot is edited.
import { memo, useMemo } from 'react';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG } from '../vol-workbench/plotRevision';
import { MONTH_SOURCES, type MonthSource, type ReportPoint4, type SpotBuildResponse } from '../../../lib/api/commodities';
import { ACCENT, BASE_COLOR, BASIS_BAR_COLOR, MUTED, RULE_COLORS, SOURCE_STYLE, STALE_OPACITY, axis, baseLayout } from './chartStyle';
import { isVersusBase, periodDates, periodLabel, type AverageRow } from './curveForm';
import { readSpot, type SpotInterpolation } from './spotForm';
import type { RuleOption } from './useLiveBuild';

const DAY = 86_400_000;
const toT = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Built points (date order) with their source. */
export function spotPoints(result: SpotBuildResponse): Array<{ date: string; price: number; source: MonthSource }> {
  return (result.report.points ?? [])
    .map(p => ({ date: p.date, price: p.price, source: ((MONTH_SOURCES as readonly string[]).includes(p.source) ? p.source : 'Interpolated') as MonthSource }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** A basis spot's base price and basis per point (empty for a plain spot). */
export function spotBasisPoints(result: SpotBuildResponse): Array<{ date: string; base: number; basis: number }> {
  return ((result.report.points ?? []) as ReportPoint4[])
    .filter(p => typeof p.base_price === 'number')
    .map(p => ({ date: p.date, base: p.base_price as number, basis: typeof p.basis === 'number' ? p.basis : p.price - (p.base_price as number) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Average quotes as segments over the days they read (the report's weights;
 * else the quote's period). `versusBase`: a spread quote (this average minus
 * the base's), a basis amount drawn on the basis axis, not a price.
 */
export function spotSegments(result: SpotBuildResponse, rows: AverageRow[]): Array<{ index: number; label: string; x0: string; x1: string; quoted: number; repriced: number; difference: number; status: string; versusBase: boolean }> {
  return (result.report.average_quotes ?? []).flatMap((q, i) => {
    const read = (q.weights ?? []).filter(w => Math.abs(w.weight) > 0).map(w => w.date).sort();
    const row = rows[i];
    const span = read.length ? { start: read[0], end: read[read.length - 1] } : row ? periodDates(row) : null;
    if (!span || !span.start || !span.end) return [];
    const versusBase = (row ? isVersusBase(row) : false) || (q as { versus_base?: boolean | null }).versus_base === true;
    return [{ index: i, label: row ? periodLabel(row) : `#${i + 1}`, x0: span.start, x1: span.end, quoted: q.repriced - q.difference, repriced: q.repriced, difference: q.difference, status: q.status, versusBase }];
  });
}

function lineThrough(points: Array<{ date: string; price: number }>, interpolation: SpotInterpolation, flat: boolean, asOf: string): { x: string[]; y: Array<number | null> } {
  const pts = points.map(p => ({ t: toT(p.date), price: p.price })).sort((a, b) => a.t - b.t);
  if (pts.length === 0) return { x: [], y: [] };
  const from = Math.min(pts[0].t, toT(asOf) || pts[0].t) - 10 * DAY;
  const to = pts[pts.length - 1].t + 20 * DAY;
  const x: string[] = [];
  const y: Array<number | null> = [];
  for (let t = from; t <= to; t += DAY) {
    x.push(iso(t));
    y.push(readSpot(pts, t, interpolation, flat));
  }
  return { x, y };
}

function SpotBuildChartImpl({
  result,
  averages,
  stale,
  ruleOptions,
  revision,
  interpolation,
  extrapolateFlat,
  asOf,
  priceUnit,
  base = null,
}: {
  result: SpotBuildResponse;
  averages: AverageRow[];
  stale: boolean;
  ruleOptions: RuleOption<SpotBuildResponse>[] | null;
  revision: string;
  interpolation: SpotInterpolation;
  extrapolateFlat: boolean;
  asOf: string;
  priceUnit: string;
  /** A basis spot's base, drawn with its own interpolation. */
  base?: { name: string; interpolation: SpotInterpolation; extrapolateFlat: boolean; points: Array<{ date: string; price: number }> } | null;
}) {
  const points = useMemo(() => spotPoints(result), [result]);
  const basis = useMemo(() => spotBasisPoints(result), [result]);
  const segments = useMemo(() => spotSegments(result, averages), [result, averages]);
  // Basis bars and spread quotes (versus base) share the right-hand basis axis.
  const basisAxis = basis.length > 0 || segments.some(s => s.versusBase);
  const data = useMemo(() => {
    const opacity = stale ? STALE_OPACITY : 1;
    const line = lineThrough(points, interpolation, extrapolateFlat, asOf);
    const traces: Array<Record<string, unknown>> = [
      { type: 'scatter', mode: 'lines', name: `${interpolation}${extrapolateFlat ? ', flat beyond' : ''}`, x: line.x, y: line.y, line: { color: MUTED, width: 1 }, opacity, hoverinfo: 'skip', connectgaps: false },
    ];
    if (base) {
      const bl = lineThrough(base.points, base.interpolation, base.extrapolateFlat, asOf);
      traces.push({ type: 'scatter', mode: 'lines', name: `Base (${base.name})`, x: bl.x, y: bl.y, line: { color: BASE_COLOR, width: 1.5, dash: 'dot' }, opacity, hoverinfo: 'skip', connectgaps: false });
    }
    if (basis.length) {
      traces.push({
        type: 'bar',
        name: 'Basis (this − base)',
        x: basis.map(b => b.date),
        y: basis.map(b => b.basis),
        yaxis: 'y2',
        opacity,
        marker: { color: BASIS_BAR_COLOR, line: { color: SOURCE_STYLE.Basis.color, width: 1 } },
        width: DAY * 5,
        hovertemplate: '%{x|%Y-%m-%d} basis %{y:.4f}<extra></extra>',
      });
      traces.push({
        type: 'scatter',
        mode: 'markers',
        name: 'Base price',
        x: basis.map(b => b.date),
        y: basis.map(b => b.base),
        opacity,
        marker: { color: BASE_COLOR, size: 5 },
        hovertemplate: '%{x|%Y-%m-%d} base price %{y:.4f}<extra></extra>',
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
        opacity,
        marker: { color: s.color, symbol: s.symbol, size: 9, line: { color: s.color, width: 1.5 } },
        hovertemplate: `%{x|%Y-%m-%d} · ${s.label}<br>%{y:.4f}<extra></extra>`,
      });
    }
    const firstOf = (versus: boolean) => segments.findIndex(s => s.versusBase === versus);
    segments.forEach((seg, k) => {
      const kind = seg.versusBase ? 'Spread quote' : 'Average quote';
      const group = seg.versusBase ? 'spread' : 'avg';
      const first = k === firstOf(seg.versusBase);
      traces.push({
        type: 'scatter',
        mode: 'lines',
        name: `${kind} (${seg.versusBase ? 'versus base, ' : ''}quoted)`,
        legendgroup: `${group}-quoted`,
        showlegend: first,
        ...(seg.versusBase ? { yaxis: 'y2' } : {}),
        x: [seg.x0, seg.x1],
        y: [seg.quoted, seg.quoted],
        opacity,
        line: { color: ACCENT, width: 4 },
        hovertemplate: `${seg.label}${seg.versusBase ? ' (spread to the base)' : ''}: quoted ${seg.quoted.toFixed(4)}<br>repriced ${seg.repriced.toFixed(4)}<br>difference ${seg.difference.toExponential(2)}${seg.status === 'Redundant' ? '<br>redundant' : ''}<extra></extra>`,
      });
      traces.push({
        type: 'scatter',
        mode: 'lines',
        name: `${kind} (repriced)`,
        legendgroup: `${group}-repriced`,
        showlegend: first,
        ...(seg.versusBase ? { yaxis: 'y2' } : {}),
        x: [seg.x0, seg.x1],
        y: [seg.repriced, seg.repriced],
        opacity,
        line: { color: '#f4f7fc', width: 1.5, dash: 'dot' },
        hoverinfo: 'skip',
      });
    });
    for (const option of ruleOptions ?? []) {
      if (!option.result) continue;
      const alt = spotPoints(option.result);
      traces.push({
        type: 'scatter',
        mode: 'lines+markers',
        name: `Rule ${option.rule}`,
        x: alt.map(p => p.date),
        y: alt.map(p => p.price),
        text: alt.map(p => p.source),
        line: { color: RULE_COLORS[option.rule], width: 2, dash: option.rule === 'Flat' ? 'dash' : 'dashdot', shape: interpolation === 'Linear' ? 'linear' : interpolation === 'BackwardFlat' ? 'vh' : 'hv' },
        marker: { color: RULE_COLORS[option.rule], size: 6 },
        hovertemplate: `${option.rule}: %{x|%Y-%m-%d} · %{text}<br>%{y:.4f}<extra></extra>`,
      });
    }
    return traces;
  }, [points, segments, ruleOptions, stale, interpolation, extrapolateFlat, asOf, base, basis]);

  const layout = useMemo(
    () =>
      baseLayout(340, {
        uirevision: revision,
        xaxis: axis('Date', { type: 'date' }),
        yaxis: axis(priceUnit ? `Price (${priceUnit})` : 'Price'),
        ...(basisAxis ? { yaxis2: axis('Basis', { overlaying: 'y', side: 'right', showgrid: false, zeroline: true }), margin: { l: 56, r: 56, t: 12, b: 44 }, barmode: 'overlay' } : {}),
      }),
    [revision, priceUnit, basisAxis],
  );

  return (
    <div data-testid="spot-build-chart" data-stale={stale ? 'yes' : 'no'} data-points={points.length} data-segments={segments.length} data-overlays={(ruleOptions ?? []).filter(o => o.result).length} data-basis-points={basis.length} data-spread-segments={segments.filter(s => s.versusBase).length} data-base={base ? 'yes' : 'no'}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
      <p className="mt-1 text-[11px] text-fg-muted">Marks are the engine&apos;s built points; the line between them is drawn by the portal with the spot&apos;s interpolation (pricing reads them in the engine).</p>
    </div>
  );
}

export const SpotBuildChart = memo(SpotBuildChartImpl);
export default SpotBuildChart;
