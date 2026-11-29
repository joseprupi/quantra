// Charts of the Validate panel (plotly, as the rest of the workbench): the
// residual map, the fit heatmap, the at-the-money error term structure, Monte
// Carlo against the quotes, and the scanned local vol when the response has
// it. They draw the engine's numbers only (see validationCharts.ts). Each is
// memoised on the response blocks it reads, so typing in the panel's inputs
// does not re-render a 10 000-point WebGL scatter.
import { memo, useMemo, useState, type ReactNode } from 'react';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG, useDatasetRevision } from '../plotRevision';
import type { AtmError, BandCell, FitQuote, LocalVolCheck, LocalVolGridRow, SimulationQuote } from './types';
import {
  ATM_PASS_PTS,
  MC_NOISE_SE,
  atmSeries,
  bandHeatmap,
  expiriesOf,
  filterResiduals,
  groupByBucket,
  hasSpreadVols,
  localVolHeatmap,
  maturityBuckets,
  mcPoints,
  residualPoints,
  spreadSegments,
  type ResidualFilter,
} from './validationCharts';
import { ERROR_MARK } from '../theme';
import { expiryTicks, longDate } from './expiryAxis';

// --- shared look (the portal's dark cards) -------------------------------------------------

const INK = '#c2cbe0';
const MUTED = '#99a6c0';
const GRID = '#1d2635';
const AXIS_LINE = '#334057';
const ZERO = '#75819b';
const MISS = ERROR_MARK;
const PASS_FILL = 'rgba(53, 183, 121, 0.10)';
const NOISE_FILL = 'rgba(184, 147, 82, 0.14)';

const axis = (title: string, extra: Record<string, unknown> = {}) => ({
  title: { text: title, font: { size: 11, color: MUTED } },
  gridcolor: GRID,
  linecolor: AXIS_LINE,
  zerolinecolor: ZERO,
  tickfont: { size: 10, color: INK },
  ...extra,
});

const baseLayout = (height: number, extra: Record<string, unknown> = {}) => ({
  height,
  autosize: true,
  paper_bgcolor: 'rgba(0,0,0,0)',
  plot_bgcolor: 'rgba(0,0,0,0)',
  font: { color: INK, size: 11 },
  margin: { l: 56, r: 12, t: 12, b: 44 },
  hoverlabel: { bgcolor: '#0d1117', bordercolor: AXIS_LINE, font: { color: '#f4f7fc', size: 11 } },
  legend: { orientation: 'h', y: -0.22, font: { size: 10, color: INK }, itemclick: 'toggle', itemdoubleclick: 'toggleothers' },
  ...extra,
});

const CONFIG = PLOT_CONFIG;

const hline = (y: number, dash = 'dash', color = ZERO) => ({
  type: 'line',
  xref: 'paper',
  x0: 0,
  x1: 1,
  y0: y,
  y1: y,
  line: { color, width: 1, dash },
});

const hband = (lo: number, hi: number, fill: string) => ({
  type: 'rect',
  xref: 'paper',
  x0: 0,
  x1: 1,
  y0: lo,
  y1: hi,
  fillcolor: fill,
  line: { width: 0 },
  layer: 'below',
});

/** A collapsible chart block with its one-line caption. */
export function ChartSection({ title, caption, testId, children, defaultOpen = true }: { title: string; caption: ReactNode; testId: string; children: ReactNode; defaultOpen?: boolean }) {
  return (
    <details open={defaultOpen} className="border border-line rounded-lg bg-surface-raised" data-testid={testId}>
      <summary className="cursor-pointer select-none px-3 py-2 text-xs font-semibold text-fg">{title}</summary>
      <div className="px-3 pb-3 space-y-2">
        <p className="text-[11px] text-fg-muted" data-testid={`${testId}-caption`}>{caption}</p>
        {children}
      </div>
    </details>
  );
}

const n2 = (v: number | undefined, d: number) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const symbolFor = (inside: boolean) => (inside ? 'circle' : 'x');

// --- 1. residual map -----------------------------------------------------------------------

export const ResidualMap = memo(function ResidualMap({ quotes, maturityEdges }: { quotes: FitQuote[] | undefined; maturityEdges: number[] | undefined }) {
  const buckets = useMemo(() => maturityBuckets(maturityEdges), [maturityEdges]);
  const points = useMemo(() => residualPoints(quotes, buckets), [quotes, buckets]);
  const expiries = useMemo(() => expiriesOf(points), [points]);
  const spread = useMemo(() => hasSpreadVols(quotes), [quotes]);
  const [filter, setFilter] = useState<ResidualFilter>({ type: 'all', outsideOnly: false });
  const [logX, setLogX] = useState(false);
  const shown = useMemo(() => filterResiduals(points, filter), [points, filter]);
  const groups = useMemo(() => groupByBucket(shown, buckets, 'inside', 'outside'), [shown, buckets]);

  const bars = useMemo(() => groups.map((g) => ({ g, seg: spreadSegments(g.points) })), [groups]);
  const barCount = bars.reduce((n, b) => n + b.seg.count, 0);

  const traces = useMemo(
    () => [
      // Spread bars first (drawn under the points): bid vol − mid to ask vol − mid.
      ...bars
        .filter((b) => b.seg.count > 0)
        .map(({ g, seg }) => ({
          type: 'scattergl',
          mode: 'lines',
          name: `${g.name} · spread`,
          legendgroup: g.bucket.key,
          showlegend: false,
          x: seg.x,
          y: seg.y,
          line: { color: g.bucket.color, width: 1 },
          opacity: 0.45,
          hoverinfo: 'skip',
        })),
      ...groups.map((g) => ({
        type: 'scattergl',
        mode: 'markers',
        name: g.name,
        legendgroup: g.bucket.key,
        x: g.points.map((p) => p.moneyness ?? null),
        y: g.points.map((p) => p.errorPts ?? null),
        customdata: g.points.map((p) => [
          p.expiry, n2(p.strike, 2), p.type ?? '', n2(p.bid, 4), n2(p.ask, 4), n2(p.midVolPct, 3), n2(p.surfaceVolPct, 3), n2(p.errorPts, 3),
          n2(p.bidVolPct, 3), n2(p.askVolPct, 3),
        ]),
        marker: {
          color: g.bucket.color,
          symbol: symbolFor(g.inside),
          size: g.inside ? 5 : 7,
          opacity: g.inside ? 0.75 : 0.95,
          line: { width: g.inside ? 0 : 1, color: g.bucket.color },
        },
        hovertemplate:
          'expiry %{customdata[0]} · K %{customdata[1]} · %{customdata[2]}<br>' +
          'bid %{customdata[3]} · ask %{customdata[4]}<br>' +
          'mid vol %{customdata[5]} % · surface vol %{customdata[6]} %<br>' +
          (spread ? 'bid vol %{customdata[8]} % · ask vol %{customdata[9]} %<br>' : '') +
          'error %{customdata[7]} vol pts<extra>K/F %{x:.4f}</extra>',
      })),
    ],
    [groups, bars, spread],
  );

  // Zoom survives re-renders and the filters; a new response or another x scale resets it.
  const uirevision = useDatasetRevision(quotes, maturityEdges, logX);
  const layout = useMemo(
    () => baseLayout(380, {
      uirevision,
      xaxis: axis('Moneyness K / F', { type: logX ? 'log' : 'linear', zeroline: false }),
      yaxis: axis('Surface − market vol (vol points)', { zeroline: false }),
      shapes: [hline(0, 'solid')],
    }),
    [uirevision, logX],
  );

  const outside = shown.filter((p) => !p.inside).length;
  const sel = 'text-xs border border-line rounded px-1 py-0.5 bg-surface-raised text-fg';

  return (
    <ChartSection
      title="Residual map"
      testId="eq-chart-residuals"
      caption={
        <>
          Every quote: surface vol minus market mid vol (vol points) against moneyness K/F; colour = maturity bucket,
          {' '}circle = priced inside the bid/ask, cross = outside.
          {spread
            ? ' Bars: each quote\'s bid/ask in vol points (bid vol − mid to ask vol − mid): the surface is inside the spread when the point is on its bar. No bar where the engine returns no bid vol (zero bid).'
            : ' Spread bars appear when the engine returns bid/ask vols.'}
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-3 text-xs text-fg-secondary">
        <label className="flex items-center gap-1">
          expiries
          <select className={sel} value={filter.expiryFrom ?? ''} onChange={(e) => setFilter({ ...filter, expiryFrom: e.target.value || undefined })} data-testid="eq-residuals-from">
            <option value="">first</option>
            {expiries.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
          to
          <select className={sel} value={filter.expiryTo ?? ''} onChange={(e) => setFilter({ ...filter, expiryTo: e.target.value || undefined })} data-testid="eq-residuals-to">
            <option value="">last</option>
            {expiries.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        </label>
        <select className={sel} value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value as ResidualFilter['type'] })} data-testid="eq-residuals-type">
          <option value="all">calls and puts</option>
          <option value="Call">calls</option>
          <option value="Put">puts</option>
        </select>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={filter.outsideOnly} onChange={(e) => setFilter({ ...filter, outsideOnly: e.target.checked })} data-testid="eq-residuals-outside" />
          outside the bid/ask only
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={logX} onChange={(e) => setLogX(e.target.checked)} data-testid="eq-residuals-logx" />
          log K/F
        </label>
        <span className="tabular-nums" data-testid="eq-residuals-count">{shown.length} quotes shown, {outside} outside{spread ? `, ${barCount} spread bars` : ''}</span>
      </div>
      <div data-testid="eq-residuals-plot" data-points={shown.length} data-bars={barCount}>
        <Plot
          data={traces as never}
          layout={layout as never}
          config={CONFIG}
          style={{ width: '100%' }}
        />
      </div>
    </ChartSection>
  );
});

// --- 2. fit heatmap ---------------------------------------------------------------------------

function Heatmap({ bands, mode, title }: { bands: BandCell[] | undefined; mode: 'fit' | 'mc'; title: string }) {
  const h = useMemo(() => bandHeatmap(bands, mode), [bands, mode]);
  const uirevision = useDatasetRevision(bands, mode);
  const data = useMemo(() => (h ? [{
    type: 'heatmap',
    x: h.x,
    y: h.y,
    z: h.z,
    text: h.text,
    customdata: h.hover,
    texttemplate: '%{text}',
    textfont: { size: 10 },
    hovertemplate: '%{customdata}<extra></extra>',
    colorscale: 'Cividis',
    zmin: 0,
    zmax: 100,
    xgap: 2,
    ygap: 2,
    hoverongaps: false,
    colorbar: { title: { text: mode === 'mc' ? '% within noise' : '% inside', side: 'right', font: { size: 10, color: MUTED } }, thickness: 10, tickfont: { size: 9, color: INK }, ticksuffix: '%' },
  }] : []), [h, mode]);
  const layout = useMemo(() => (h ? baseLayout(70 + 34 * h.y.length, {
    uirevision,
    margin: { l: 78, r: 8, t: 8, b: 40 },
    xaxis: axis('Moneyness K / F', { type: 'category', showgrid: false }),
    yaxis: axis('Maturity', { type: 'category', showgrid: false }),
  }) : null), [h, uirevision]);
  if (!h) return <div className="text-xs text-fg-disabled">No band table ({title}).</div>;
  return (
    <div data-testid={`eq-heatmap-${mode}`}>
      <div className="text-[11px] text-fg-secondary font-medium">{title}</div>
      <Plot
        data={data as never}
        layout={layout as never}
        config={CONFIG}
        style={{ width: '100%' }}
      />
    </div>
  );
}

export const FitHeatmaps = memo(function FitHeatmaps({ fitBands, mcBands }: { fitBands: BandCell[] | undefined; mcBands: BandCell[] | undefined }) {
  const both = !!fitBands && !!mcBands;
  return (
    <ChartSection
      title="Fit by moneyness band and maturity"
      testId="eq-chart-heatmap"
      caption={<>Colour = share of the quotes in the cell inside the bid/ask{mcBands ? ' (Monte Carlo: within 3.5 standard errors of it)' : ''}; text = RMS vol error in vol points · number of quotes; blank = no quote.</>}
    >
      <div className={both ? 'grid grid-cols-1 xl:grid-cols-2 gap-3' : ''}>
        {fitBands && <Heatmap bands={fitBands} mode="fit" title="Fit (Black on the surface)" />}
        {mcBands && <Heatmap bands={mcBands} mode="mc" title="Monte Carlo (local vol)" />}
      </div>
    </ChartSection>
  );
});

// --- 3. at-the-money error term structure -------------------------------------------------------

export const AtmErrorChart = memo(function AtmErrorChart({ atm }: { atm: AtmError[] | undefined }) {
  const pts = useMemo(() => atmSeries(atm), [atm]);
  const uirevision = useDatasetRevision(atm);
  const ticks = useMemo(() => expiryTicks(pts), [pts]);
  const figure = useMemo(() => {
    const miss = pts.map((p) => p.errorPts !== undefined && Math.abs(p.errorPts) > ATM_PASS_PTS);
    // Keep the pass band inside the frame (autorange stops at the shapes' edge).
    const reach = Math.max(ATM_PASS_PTS * 1.3, ...pts.map((p) => Math.abs(p.errorPts ?? 0) * 1.1));
    return {
      data: [{
        type: 'scatter',
        mode: 'lines+markers',
        name: 'ATM error',
        x: pts.map((p) => p.expiry),
        y: pts.map((p) => p.errorPts ?? null),
        customdata: pts.map((p) => [n2(p.strike, 2), n2(p.marketVolPct, 3), n2(p.modelVolPct, 3), longDate(p.expiry)]),
        line: { color: '#b89352', width: 1.5 },
        marker: { size: 7, color: miss.map((m) => (m ? MISS : '#b89352')), symbol: miss.map((m) => (m ? 'x' : 'circle')) },
        hovertemplate: '%{customdata[3]} · K %{customdata[0]}<br>market %{customdata[1]} % · surface %{customdata[2]} %<br>error %{y:.3f} vol pts<extra></extra>',
      }],
      layout: baseLayout(260, {
        uirevision,
        showlegend: false,
        // True date spacing, ≤ 8 calendar ticks (40-80 expiries would crowd the axis).
        xaxis: axis('Expiry', { type: 'date', tickmode: 'array', tickvals: ticks.dates, ticktext: ticks.ticktext }),
        yaxis: axis('ATM error (vol points)', { zeroline: false, range: [-reach, reach] }),
        shapes: [hband(-ATM_PASS_PTS, ATM_PASS_PTS, PASS_FILL), hline(ATM_PASS_PTS), hline(-ATM_PASS_PTS), hline(0, 'solid')],
      }),
    };
  }, [pts, uirevision, ticks]);
  if (pts.length === 0) return null;
  return (
    <ChartSection
      title="At-the-money error by expiry"
      testId="eq-chart-atm"
      caption={<>Surface minus market vol at the money (vol points) per expiry; the shaded band is the verdict's ±{ATM_PASS_PTS} vol point pass line, red = outside it.</>}
    >
      <div data-testid="eq-atm-plot" data-points={pts.length}>
        <Plot
          data={figure.data as never}
          layout={figure.layout as never}
          config={CONFIG}
          style={{ width: '100%' }}
        />
      </div>
    </ChartSection>
  );
});

// --- 4. Monte Carlo against the quotes -------------------------------------------------------------

export const McErrorChart = memo(function McErrorChart({ quotes, maturityEdges }: { quotes: SimulationQuote[] | undefined; maturityEdges: number[] | undefined }) {
  const buckets = useMemo(() => maturityBuckets(maturityEdges), [maturityEdges]);
  const points = useMemo(() => mcPoints(quotes, buckets), [quotes, buckets]);
  const [unit, setUnit] = useState<'se' | 'pts'>('se');
  const groups = useMemo(() => groupByBucket(points, buckets, 'within noise', 'outside noise'), [points, buckets]);
  const traces = useMemo(
    () => groups.map((g) => ({
      type: 'scattergl',
      mode: 'markers',
      name: g.name,
      legendgroup: g.bucket.key,
      x: g.points.map((p) => p.moneyness ?? null),
      y: g.points.map((p) => (unit === 'se' ? p.ySe : p.yPts)),
      customdata: g.points.map((p) => [
        p.expiry, n2(p.strike, 2), p.type ?? '', n2(p.bid, 4), n2(p.ask, 4), n2(p.mcPrice, 4), n2(p.se, 4), n2(p.midVolPct, 3), n2(p.mcVolPct, 3),
        p.ySe === null ? '—' : p.ySe.toFixed(2), p.yPts === null ? '—' : p.yPts.toFixed(3),
      ]),
      marker: { color: g.bucket.color, symbol: symbolFor(g.inside), size: g.inside ? 5 : 7, opacity: g.inside ? 0.75 : 0.95, line: { width: g.inside ? 0 : 1, color: g.bucket.color } },
      hovertemplate:
        'expiry %{customdata[0]} · K %{customdata[1]} · %{customdata[2]}<br>' +
        'bid %{customdata[3]} · ask %{customdata[4]}<br>' +
        'MC %{customdata[5]} ± %{customdata[6]} (1 SE)<br>' +
        'mid vol %{customdata[7]} % · MC vol %{customdata[8]} %<br>' +
        'MC − mid %{customdata[9]} SE · vol error %{customdata[10]} vol pts<extra>K/F %{x:.4f}</extra>',
    })),
    [groups, unit],
  );
  // A new response or another unit resets the zoom; nothing else does.
  const uirevision = useDatasetRevision(quotes, maturityEdges, unit);
  const layout = useMemo(
    () => baseLayout(340, {
      uirevision,
      xaxis: axis('Moneyness K / F', { zeroline: false }),
      yaxis: axis(unit === 'se' ? 'MC − mid (standard errors)' : 'MC vol − market vol (vol points)', { zeroline: false }),
      shapes: unit === 'se'
        ? [hband(-MC_NOISE_SE, MC_NOISE_SE, NOISE_FILL), hline(MC_NOISE_SE), hline(-MC_NOISE_SE), hline(0, 'solid')]
        : [hline(0, 'solid')],
    }),
    [uirevision, unit],
  );
  if (points.length === 0) return null;
  const outside = points.filter((p) => !p.inside).length;
  return (
    <ChartSection
      title="Monte Carlo against the quotes"
      testId="eq-chart-mc"
      caption={
        unit === 'se'
          ? <>Monte Carlo price minus market mid, in standard errors, against K/F; shaded = ±{MC_NOISE_SE} SE around the mid. The engine's test widens it by the half spread (bid − {MC_NOISE_SE} SE to ask + {MC_NOISE_SE} SE): cross = outside that test.</>
          : <>Black vol of the Monte Carlo price minus market mid vol (vol points) against K/F; cross = outside the engine's noise test (bid − {MC_NOISE_SE} SE to ask + {MC_NOISE_SE} SE).</>
      }
    >
      <div className="flex flex-wrap items-center gap-3 text-xs text-fg-secondary">
        <select className="text-xs border border-line rounded px-1 py-0.5 bg-surface-raised text-fg" value={unit} onChange={(e) => setUnit(e.target.value as 'se' | 'pts')} data-testid="eq-mc-unit">
          <option value="se">in standard errors</option>
          <option value="pts">in vol points</option>
        </select>
        <span className="tabular-nums">{points.length} quotes, {outside} outside the noise</span>
      </div>
      <div data-testid="eq-mc-plot" data-points={points.length}>
        <Plot
          data={traces as never}
          layout={layout as never}
          config={CONFIG}
          style={{ width: '100%' }}
        />
      </div>
    </ChartSection>
  );
});

// --- 5. scanned local vol (present only when the request asked for the grid) -----------------------

const yrs4 = (t: number) => t.toFixed(4);

export const LocalVolMap = memo(function LocalVolMap({ rows, check }: { rows: LocalVolGridRow[] | undefined; check: LocalVolCheck | undefined }) {
  const h = useMemo(() => localVolHeatmap(rows, check), [rows, check]);
  const data = useMemo(() => {
    if (!h) return [];
    return [
      // One strip per scan time: the rows have their own strikes. Shared colour axis.
      ...h.rows.map((r, i) => ({
        type: 'heatmap',
        x: r.strikes,
        y: [i - 0.5, i + 0.5],
        z: [r.volPct],
        coloraxis: 'coloraxis',
        hoverongaps: false,
        name: `T ${yrs4(r.time)}`,
        hovertemplate: `T ${yrs4(r.time)}y · K %{x:.2f}<br>local vol %{z:.3f} %<extra></extra>`,
      })),
      ...(h.refused.strike.length > 0
        ? [{
          type: 'scatter',
          mode: 'markers',
          name: `refused (${h.refused.strike.length})`,
          x: h.refused.strike,
          y: h.refused.row,
          customdata: h.refused.time.map(yrs4),
          marker: { color: MISS, symbol: 'x', size: 7, line: { width: 1, color: MISS } },
          hovertemplate: 'refused: T %{customdata}y · K %{x:.2f}<extra></extra>',
        }]
        : []),
      ...(h.min
        ? [{
          type: 'scatter',
          mode: 'markers',
          name: 'smallest local variance',
          x: [h.min.strike],
          y: [h.min.row],
          marker: { color: '#f4f7fc', symbol: 'diamond', size: 11, line: { color: '#05070b', width: 1.5 } },
          hovertemplate: `smallest local variance ${n2(h.min.variance, 6)}<br>T ${yrs4(h.min.time)}y · K %{x:.2f}<extra></extra>`,
        }]
        : []),
    ];
  }, [h]);
  const uirevision = useDatasetRevision(rows, check);
  const layout = useMemo(() => {
    if (!h) return null;
    // Tick every row on a short scan, about 12 labels on a long one.
    const step = Math.max(1, Math.ceil(h.rows.length / 12));
    const ticks = h.rows.map((_, i) => i).filter((i) => i % step === 0);
    return baseLayout(Math.min(640, 140 + 16 * h.rows.length), {
      uirevision,
      margin: { l: 70, r: 12, t: 12, b: 44 },
      coloraxis: {
        colorscale: 'Viridis',
        colorbar: { title: { text: 'local vol %', side: 'right', font: { size: 10, color: MUTED } }, thickness: 10, tickfont: { size: 9, color: INK } },
      },
      xaxis: axis('Strike', { zeroline: false }),
      yaxis: axis('Scan time T (years)', {
        zeroline: false,
        showgrid: false,
        range: [-0.5, h.rows.length - 0.5],
        tickmode: 'array',
        tickvals: ticks,
        ticktext: ticks.map((i) => yrs4(h.rows[i].time)),
      }),
    });
  }, [h, uirevision]);
  if (!h) return null;
  return (
    <ChartSection
      title="Local vol scan"
      testId="eq-chart-localvol"
      caption={
        <>
          Dupire local vol at every point the arbitrage scan evaluated: one strip per scan time (rows evenly spaced, labelled by time in years;
          {' '}each row spans the strikes of its expiry's region). Red cross = refused point (QuantLib threw), blank in the strip; diamond = the engine's smallest local variance.
        </>
      }
    >
      <div className="text-xs text-fg-secondary tabular-nums">
        {h.rows.length} times · {h.points} points · {h.refused.strike.length} refused
        {h.min && <> · smallest local variance {n2(h.min.variance, 6)} at K {n2(h.min.strike, 2)}, T {yrs4(h.min.time)}y</>}
      </div>
      <div data-testid="eq-localvol-plot" data-rows={h.rows.length} data-points={h.points - h.refused.strike.length} data-refused={h.refused.strike.length} data-min={h.min ? 'yes' : 'no'}>
        <Plot
          data={data as never}
          layout={layout as never}
          config={CONFIG}
          style={{ width: '100%' }}
        />
      </div>
    </ChartSection>
  );
});
