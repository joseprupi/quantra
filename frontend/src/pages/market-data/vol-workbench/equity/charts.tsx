// Charts of the equity-vol panels (plotly, as the rest of the workbench).
// They draw engine numbers only; vols are shown in percent.
import { memo, useMemo, type ReactNode } from 'react';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG, useDatasetRevision } from '../plotRevision';
import { ERROR_MARK, TURBO, TURBO_SCALE } from '../theme';
import { expiryTicks, expiryTimes, longDate, shortDate } from './expiryAxis';
import { surfaceView, type RegionInfo, type SurfaceView } from './surfaceRegions';
import { volAxisMax } from './extrapolationPref';
import { useElementSize } from './ui';

export interface LineSeries {
  name: string;
  x: number[];
  y: Array<number | undefined>;
  color: string;
  dash?: 'solid' | 'dot' | 'dash';
  /** Hover text per point (replaces "K=x"). */
  text?: string[];
}

export interface PointSeries {
  name: string;
  x: number[];
  y: Array<number | undefined>;
  color: string;
  symbol?: string;
  size?: number;
  text?: string[];
}

/**
 * A shaded band between two curves (vols in decimal), as runs: no shading is
 * drawn between runs (a gap = a point where one side is absent).
 */
export interface BandSeries {
  name: string;
  runs: Array<{ x: number[]; lo: number[]; hi: number[] }>;
  color: string;
  fill: string;
}

/** A vertical marker line at an x (a strike clamp); the label sits on the side it points to. */
export interface VLine {
  x: number;
  label: string;
  color: string;
  side?: 'left' | 'right';
}

/** Plotly traces of a band: per run a lower edge and an upper edge filled to it (a lone point: a vertical tick). */
export function bandTraces(band: BandSeries): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  band.runs.forEach((r, i) => {
    const lo = r.lo.map((v) => v * 100);
    const hi = r.hi.map((v) => v * 100);
    const common = { legendgroup: 'band', line: { color: band.color, width: 0.5 } };
    if (r.x.length === 1) {
      out.push({ type: 'scatter', mode: 'lines', ...common, name: band.name, showlegend: i === 0, x: [r.x[0], r.x[0]], y: [lo[0], hi[0]], line: { color: band.color, width: 3 }, hovertemplate: `bid/ask vol %{y:.3f}%<br>K=%{x}<extra></extra>` });
      return;
    }
    out.push({ type: 'scatter', mode: 'lines', ...common, name: `${band.name} (bid)`, showlegend: false, x: r.x, y: lo, hovertemplate: `bid vol %{y:.3f}%<br>K=%{x}<extra></extra>` });
    out.push({ type: 'scatter', mode: 'lines', ...common, name: band.name, showlegend: i === 0, x: r.x, y: hi, fill: 'tonexty', fillcolor: band.fill, hovertemplate: `ask vol %{y:.3f}%<br>K=%{x}<extra></extra>` });
  });
  return out;
}

const toPct = (ys: Array<number | undefined>) => ys.map((v) => (v === undefined || !Number.isFinite(v) ? null : v * 100));

const NO_LINES: LineSeries[] = [];
const NO_POINTS: PointSeries[] = [];
const NO_VLINES: VLine[] = [];

/**
 * Memoised on its props: callers pass memoised series and a `uirevision` naming
 * the dataset (response request id + expiry), so a box zoom survives any
 * re-render that does not change what is drawn. Without one the title keys it.
 */
export const SmileChart = memo(function SmileChart({
  title,
  lines = NO_LINES,
  points = NO_POINTS,
  height = 300,
  xTitle = 'Strike',
  band,
  vlines = NO_VLINES,
  xRange,
  yRange,
  xTicks,
  xHover = 'K',
  uirevision,
  framed = true,
  yTitle = 'Vol (%)',
  testId = 'eq-smile-chart',
}: {
  title: string;
  lines?: LineSeries[];
  points?: PointSeries[];
  height?: number;
  xTitle?: string;
  band?: BandSeries | null;
  vlines?: VLine[];
  /** Fixed strike range (e.g. the fitted region when the extrapolation is hidden); default autorange. */
  xRange?: [number, number] | null;
  /** Fixed vol range (decimal), e.g. capped when the extrapolated wings explode; default autorange. */
  yRange?: [number, number] | null;
  /** Fixed x ticks (e.g. expiry dates on a time axis). */
  xTicks?: { tickvals: number[]; ticktext: string[] } | null;
  /** Label of x in the hover ("K" for strikes). */
  xHover?: string;
  uirevision?: string;
  /** Own border card (default); false when the caller's card holds it with its controls. */
  framed?: boolean;
  /** Title of the y axis (vols in percent by default). */
  yTitle?: string;
  testId?: string;
}) {
  const revision = uirevision ?? title;
  const data = useMemo(() => [
    ...(band ? bandTraces(band) : []),
    ...lines.map((l) => ({
      type: 'scatter',
      mode: 'lines',
      name: l.name,
      x: l.x,
      y: toPct(l.y),
      line: { color: l.color, width: 2, dash: l.dash ?? 'solid' },
      text: l.text,
      hovertemplate: `${l.name}<br>${l.text ? '%{text}' : `${xHover}=%{x}`}<br>vol=%{y:.3f}%<extra></extra>`,
    })),
    ...points.map((p) => ({
      type: 'scatter',
      mode: 'markers',
      name: p.name,
      x: p.x,
      y: toPct(p.y),
      text: p.text,
      marker: { color: p.color, size: p.size ?? 6, symbol: p.symbol ?? 'circle' },
      hovertemplate: `${p.name}<br>${xHover}=%{x}<br>vol=%{y:.3f}%${p.text ? '<br>%{text}' : ''}<extra></extra>`,
    })),
  ], [band, lines, points, xHover]);
  const layout = useMemo(() => ({
    uirevision: revision,
    title: { text: title, font: { size: 12 } },
    height,
    autosize: true,
    margin: { l: 50, r: 10, t: 30, b: 40 },
    xaxis: {
      title: { text: xTitle },
      ...(xRange ? { range: xRange } : { autorange: true }),
      ...(xTicks ? { tickmode: 'array', tickvals: xTicks.tickvals, ticktext: xTicks.ticktext } : {}),
    },
    yaxis: { title: { text: yTitle }, ...(yRange ? { range: [yRange[0] * 100, yRange[1] * 100] } : { autorange: true }) },
    legend: { orientation: 'h', y: -0.25, font: { size: 10 } },
    shapes: vlines.map((v) => ({ type: 'line', xref: 'x', yref: 'paper', x0: v.x, x1: v.x, y0: 0, y1: 1, line: { color: v.color, width: 1, dash: 'dot' } })),
    annotations: vlines.map((v) => ({
      x: v.x,
      xref: 'x',
      yref: 'paper',
      y: 1,
      yanchor: 'bottom',
      xanchor: v.side === 'right' ? 'left' : v.side === 'left' ? 'right' : 'center',
      text: v.side === 'right' ? `${v.label} ▸` : v.side === 'left' ? `◂ ${v.label}` : v.label,
      showarrow: false,
      font: { size: 9, color: v.color },
    })),
  }), [revision, title, height, xTitle, vlines, xRange, yRange, xTicks, yTitle]);
  return (
    <div className={framed ? 'border border-line rounded-lg p-1 bg-surface-raised' : ''} data-testid={testId} data-band={band ? 'yes' : 'no'} data-clamps={vlines.length} data-uirevision={revision}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} />
    </div>
  );
});

export interface Marker3D {
  x: number;
  y: number;
  z: number;
  text: string;
  color: string;
}

/** A line drawn on the 3D surface (x strikes, y times, z decimal vols). */
export interface HighlightLine {
  name: string;
  color: string;
  x: number[];
  y: number[];
  z: Array<number | null>;
}
const NO_HIGHLIGHTS: HighlightLine[] = [];

/** Colours of the fitted / extrapolated parts and of the fitted edges. */
export const EXTRAPOLATED_COLOR = '#a3a3a3';
export const EDGE_COLOR = '#262626';

/** The "hide extrapolation" switch shared by a panel's smile and 3D charts (checked = hidden). */
export function ExtrapolationToggle({ hidden, onChange, disabled, testId = 'eq-hide-extrapolation' }: { hidden: boolean; onChange: (hidden: boolean) => void; disabled?: boolean; testId?: string }) {
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary" title="Grid nodes outside the strikes quoted on their expiry are extrapolation: no quote constrains them.">
      <input type="checkbox" checked={hidden} disabled={disabled} onChange={(e) => onChange(e.target.checked)} data-testid={testId} />
      hide extrapolation (no quotes)
    </label>
  );
}

/** "follow hover": checked = hovering the 3D surface moves the linked charts; a click locks them. */
export function FollowHoverToggle({ following, onChange, title, testId }: { following: boolean; onChange: (follow: boolean) => void; title: string; testId: string }) {
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary" title={title}>
      <input type="checkbox" checked={following} onChange={(e) => onChange(e.target.checked)} data-testid={testId} />
      follow hover
    </label>
  );
}

/** What the 3D chart says under the plot about regions, unusable expiries and unknowns. */
export function surfaceCaption(view: SurfaceView, hidden: boolean, volCap?: { max: number; extrapolatedMax: number } | null): string[] {
  const out: string[] = [];
  if (!view.hasRegions) {
    out.push('Fitted region unknown (no quotes for this surface here): the whole returned grid is drawn, extrapolation included.');
  } else if (view.extrapolatedNodes > 0) {
    out.push(hidden
      ? `Only the fitted region is drawn (strikes quoted on each expiry), with a one-node grey border so the expiries join; ${view.extrapolatedNodes} grid nodes of extrapolation hidden.`
      : `Grey = extrapolated (no quotes): ${view.extrapolatedNodes} grid nodes outside the strikes quoted on their expiry; dark lines = fitted edges. One opaque surface (a single surface cannot be partly translucent).`);
    if (!hidden && volCap) {
      out.push(`vol axis capped at ${(volCap.max * 100).toFixed(1)}% (3 × the fitted max); extrapolated vols reach ${(volCap.extrapolatedMax * 100).toFixed(1)}%.`);
    }
  }
  if (view.unknownRows.length > 0) out.push(`Fitted region unknown on ${view.unknownRows.length} expiries (drawn as returned).`);
  if (view.omitted.length > 0) {
    out.push(`Not drawn: ${view.omitted.map((o) => `${shortDate(o.expiry)} (${o.reason})`).join('; ')}.`);
  }
  return out;
}

/** Hover text per node: full expiry date and fitted / extrapolated. */
function nodeText(view: SurfaceView): string[][] {
  return view.rows.map((r, i) => view.status[i].map((s) => `${longDate(r.expiry)} · ${s === 'extrapolated' ? 'extrapolated (no quotes)' : s === 'fitted' ? 'fitted' : 'fitted region unknown'}`));
}

export { TURBO };

/** Share of the colour axis [0, 1] below the vols: extrapolated cells sit at 0 (grey), fitted vols map onto [GREY_BAND, 1]. */
export const GREY_BAND = 0.1;

/** Turbo on [GREY_BAND, 1] with a flat grey band under it (cells are coloured flat by status, so no grey-to-Turbo ramp is ever drawn). */
export const STATUS_COLORSCALE: Array<[number, string]> = [
  [0, EXTRAPOLATED_COLOR],
  [GREY_BAND / 2, EXTRAPOLATED_COLOR],
  ...TURBO.map((c, i): [number, string] => [GREY_BAND + ((1 - GREY_BAND) * i) / (TURBO.length - 1), c]),
];

/**
 * Doubled-node mesh: node d (0 .. 2(n−1)−1) of a doubled axis is original
 * node ceil(d/2), i.e. 0, 1, 1, 2, 2, …, n−1. Nodes 2c and 2c+1 are the two
 * corners of original cell c; the zero-width cells between duplicates have
 * no area. An axis of fewer than 2 nodes is kept as is.
 */
export const originalIndex = (d: number): number => (d + 1) >> 1;

/** The axis with every interior node duplicated (see `originalIndex`). */
export function doubledAxis<T>(a: T[]): T[] {
  if (a.length < 2) return a.slice();
  return Array.from({ length: 2 * (a.length - 1) }, (_, d) => a[originalIndex(d)]);
}

/** Original cell of doubled node d (an axis of one node: cell 0). */
const cellOf = (d: number, n: number): number => (n < 2 ? 0 : d >> 1);

/**
 * The grid as ONE plotly surface. Plotly draws a cell only when its four
 * corners are set: two traces (fitted / extrapolated) leave every cell
 * between two expiries whose quoted ranges differ out of both, i.e. holes.
 *
 * Plotly also blends `surfacecolor` across a cell, so a grey (extrapolated)
 * corner next to a fitted one shaded the cell from grey through the low end
 * of Turbo: a dark rim along the fitted edge that read as "low vol". The
 * mesh is therefore doubled (`doubledAxis` on strikes and times): every
 * original cell owns its four corners and is coloured from its own status:
 * a cell whose four corners are fitted keeps the vols at its corners (on
 * Turbo, scaled to the fitted vol range, smooth inside and across fitted
 * cells since the shared corners carry the same value); a cell touching an
 * extrapolated node is flat grey. Geometry is unchanged (duplicated nodes
 * carry the original z). Hover text follows `originalIndex`; a hovered /
 * clicked node's x / y are the original strike / time (plotly's
 * `pointNumber` = [x index, y index] on the doubled mesh: `originalIndex` of
 * each is the original strike / row index).
 *
 * Shown mode: every usable node set; hidden extrapolation: the fitted nodes
 * plus a one-node grey halo, so the rows still join. Opacity is per trace,
 * so the extrapolated part is opaque grey. `z` = vols in percent;
 * `surfacecolor` in [0, 1].
 */
export function surfaceTrace(view: SurfaceView, hide: boolean): Record<string, unknown> {
  const text = nodeText(view);
  const y = view.rows.map((r) => r.time);
  if (!view.hasRegions) {
    return { name: 'returned grid', x: view.strikes, y, z: pctRows(view.all), text, colorscale: TURBO_SCALE };
  }
  const rows = hide ? view.halo : view.all;
  const range = view.fittedVolRange;
  const nRows = rows.length;
  const nK = view.strikes.length;
  const notExtrap = (i: number, k: number) => view.status[i]?.[k] !== undefined && view.status[i][k] !== 'extrapolated';
  // Cell (ci, ck) is fitted when its four corners (one node on a single-node axis) are fitted.
  const cellFitted = Array.from({ length: Math.max(1, nRows - 1) }, (_, ci) => Array.from({ length: Math.max(1, nK - 1) }, (_, ck) => {
    const is = nRows < 2 ? [ci] : [ci, ci + 1];
    const ks = nK < 2 ? [ck] : [ck, ck + 1];
    return is.every((i) => ks.every((k) => notExtrap(i, k)));
  }));
  const di = doubledAxis(Array.from({ length: nRows }, (_, i) => i));
  const dk = doubledAxis(Array.from({ length: nK }, (_, k) => k));
  const volColor = (v: number) => {
    if (!range) return 0;
    const t = range[1] > range[0] ? (v - range[0]) / (range[1] - range[0]) : 0.5;
    return GREY_BAND + (1 - GREY_BAND) * Math.min(1, Math.max(0, t));
  };
  const z = di.map((i) => dk.map((k) => {
    const v = rows[i][k];
    return v === null || !Number.isFinite(v) ? null : v * 100;
  }));
  const surfacecolor = di.map((i, a) => dk.map((k, b) => {
    const v = rows[i][k];
    if (v === null || !Number.isFinite(v)) return null;
    return cellFitted[cellOf(a, nRows)][cellOf(b, nK)] ? volColor(v) : 0;
  }));
  return {
    name: hide ? 'fitted (quoted strikes)' : 'surface: colour = fitted vol, grey = extrapolated',
    x: dk.map((k) => view.strikes[k]),
    y: di.map((i) => y[i]),
    z,
    surfacecolor,
    text: di.map((i) => dk.map((k) => text[i][k])),
    cmin: 0,
    cmax: 1,
    colorscale: STATUS_COLORSCALE,
  };
}

const pctRows = (rows: Array<Array<number | null>>) => rows.map((row) => row.map((v) => (v === null || !Number.isFinite(v) ? null : v * 100)));

function edgeTrace(view: SurfaceView): Record<string, unknown> | null {
  const { lo, hi } = view.edges;
  if (lo.length === 0) return null;
  const xs: Array<number | null> = [];
  const ys: Array<number | null> = [];
  const zs: Array<number | null> = [];
  const text: string[] = [];
  for (const side of [lo, hi]) {
    if (xs.length > 0) {
      xs.push(null);
      ys.push(null);
      zs.push(null);
      text.push('');
    }
    for (const p of side) {
      xs.push(p.strike);
      ys.push(p.time);
      zs.push(p.vol * 100);
      text.push(`fitted edge · ${longDate(p.expiry)} · K=${p.strike}`);
    }
  }
  return {
    type: 'scatter3d',
    mode: 'lines',
    name: 'fitted edge (quoted strikes)',
    x: xs,
    y: ys,
    z: zs,
    text,
    connectgaps: false,
    line: { color: EDGE_COLOR, width: 4 },
    hovertemplate: '%{text}<extra></extra>',
    showlegend: true,
  };
}

/**
 * A strike x expiry grid (z[i][k], decimal vols) as a surface on a time axis
 * (years, true spacing; ≤ 8 date ticks). With `regions`: one surface, the
 * fitted nodes coloured by vol, the extrapolated nodes grey (hidden when
 * `hideExtrapolation`, but a one-node halo), the fitted edges as dark lines; unusable
 * expiries left out. Without: the grid as returned, said so in the caption.
 */
export function GridSurface3D({
  strikes,
  expiryLabels,
  z,
  times,
  regions,
  hideExtrapolation = false,
  markers = [],
  height = 440,
  uirevision: fixedRevision,
  highlights = NO_HIGHLIGHTS,
  onHoverPoint,
  onClickPoint,
  onUnhoverPoint,
  fill = false,
  header,
  strikeTitle = 'Strike',
  strikeHover = 'K',
  testId = 'eq-surface-3d',
}: {
  strikes: number[];
  expiryLabels: string[];
  z: number[][];
  /** Time (years) of each grid row; default: from the dates (Act/365 from the first). */
  times?: number[];
  regions?: RegionInfo | null;
  hideExtrapolation?: boolean;
  markers?: Marker3D[];
  height?: number;
  /** Keep the camera across new grids while this stays the same (the lab's recalibrations); default: a new grid resets it. */
  uirevision?: string;
  /** Lines drawn on the surface (e.g. "selected expiry" / "selected moneyness" of the 2D slices); z in decimal vols. */
  highlights?: HighlightLine[];
  /** Plotly hover / click on the surface: the point's strike and time (years). */
  onHoverPoint?: (event: unknown) => void;
  onClickPoint?: (event: unknown) => void;
  /** Plotly unhover (the pointer left the surface). */
  onUnhoverPoint?: () => void;
  /**
   * Fill the parent's height (a grid cell stretched to the column beside it):
   * the plot takes the card's height minus the header and the caption,
   * measured (at least 440 px stacked, 300 px beside the slices); `height`
   * is the plot's height until it is measured.
   */
  fill?: boolean;
  /** A row at the top of the card (same height as the slices' control rows). */
  header?: ReactNode;
  /** Strike axis title and its name in hovers (a swaption grid: spreads or tenors). */
  strikeTitle?: string;
  strikeHover?: string;
  testId?: string;
}) {
  const [plotBox, plotSize] = useElementSize<HTMLDivElement>();
  // Camera survives re-renders and the extrapolation toggle; a new grid resets it unless a fixed revision is given.
  const datasetRevision = useDatasetRevision(strikes, expiryLabels, z);
  const uirevision = fixedRevision ?? datasetRevision;
  const rowTimes = useMemo(() => times ?? expiryTimes(expiryLabels, []), [times, expiryLabels]);
  const view = useMemo(() => surfaceView({ strikes, expiries: expiryLabels, z }, rowTimes, regions), [strikes, expiryLabels, z, rowTimes, regions]);
  const hide = hideExtrapolation && view.hasRegions;
  // Shown extrapolation: the extrapolated vol span (decimal) for the vol axis.
  const extrapRange = useMemo<[number, number] | null>(() => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const row of view.extrapolated) {
      for (const v of row) {
        if (v === null || !Number.isFinite(v)) continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    return lo <= hi ? [lo, hi] : null;
  }, [view]);
  const shownCap = useMemo(() => {
    if (hide || !view.hasRegions || !view.fittedVolRange) return null;
    const cap = volAxisMax(view.fittedVolRange[1], extrapRange ? extrapRange[1] : null);
    const lo = Math.max(0, Math.min(view.fittedVolRange[0], extrapRange ? extrapRange[0] : Infinity) * 0.9);
    return { lo, ...cap };
  }, [hide, view, extrapRange]);
  const ticks = useMemo(() => expiryTicks(view.rows.map((r) => ({ expiry: r.expiry, time: r.time }))), [view]);
  const data = useMemo(() => {
    const traces: Array<Record<string, unknown>> = [
      {
        type: 'surface',
        ...surfaceTrace(view, hide),
        showscale: false,
        showlegend: view.hasRegions,
        hovertemplate: `${strikeHover}=%{x}<br>%{text}<br>vol=%{z:.3f}%<extra></extra>`,
      },
    ];
    const edge = view.hasRegions ? edgeTrace(view) : null;
    if (edge) traces.push(edge);
    for (const h of highlights) {
      traces.push({
        type: 'scatter3d',
        mode: 'lines',
        name: h.name,
        x: h.x,
        y: h.y,
        z: h.z.map((v) => (v === null || !Number.isFinite(v) ? null : v * 100)),
        line: { color: h.color, width: 8 },
        hovertemplate: `${h.name}<br>${strikeHover}=%{x}<br>vol=%{z:.3f}%<extra></extra>`,
        showlegend: true,
      });
    }
    if (markers.length > 0) {
      traces.push({
        type: 'scatter3d',
        mode: 'markers',
        name: 'markers',
        showlegend: false,
        x: markers.map((m) => m.x),
        y: markers.map((m) => m.y),
        z: markers.map((m) => m.z * 100),
        text: markers.map((m) => m.text),
        marker: { size: 6, color: markers.map((m) => m.color), symbol: 'diamond' },
        hovertemplate: '%{text}<extra></extra>',
      });
    }
    return traces;
  }, [view, hide, markers, highlights, strikeHover]);
  const layout = useMemo(() => {
    // Hidden extrapolation: frame the fitted region (outliers in the wings must not flatten the plot).
    // Shown: full strikes, vols up to max(fitted max × 1.1, extrapolated max), capped at 3 × the fitted max.
    const zRange = hide && view.fittedVolRange
      ? [Math.max(0, view.fittedVolRange[0] * 100 * 0.9), view.fittedVolRange[1] * 100 * 1.1]
      : shownCap ? [shownCap.lo * 100, shownCap.max * 100] : undefined;
    const kr = view.fittedStrikeRange;
    const xRange = hide && kr ? [kr[0] - (kr[1] - kr[0]) * 0.03, kr[1] + (kr[1] - kr[0]) * 0.03] : undefined;
    const fitted = fill && plotSize && plotSize.height > 0 ? plotSize : null;
    return {
      uirevision,
      height: fitted ? fitted.height : height,
      ...(fitted ? { width: fitted.width } : {}),
      autosize: true,
      margin: { l: 0, r: 0, t: 10, b: 0 },
      showlegend: view.hasRegions || highlights.length > 0,
      legend: { orientation: 'h', x: 0, y: 1, font: { size: 10 } },
      scene: {
        uirevision,
        xaxis: { title: { text: strikeTitle }, ...(xRange ? { range: xRange } : { autorange: true }) },
        yaxis: { title: { text: 'Expiry' }, tickmode: 'array', tickvals: ticks.tickvals, ticktext: ticks.ticktext },
        zaxis: { title: { text: 'Vol (%)' }, ...(zRange ? { range: zRange } : { autorange: true }) },
      },
    };
  }, [uirevision, height, ticks, hide, view, shownCap, highlights.length, fill, plotSize, strikeTitle]);
  const caption = surfaceCaption(view, hide, shownCap?.capped && extrapRange ? { max: shownCap.max, extrapolatedMax: extrapRange[1] } : null);
  const plot = <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={fill ? { position: 'absolute', inset: 0 } : { width: '100%' }} onHover={onHoverPoint as never} onClick={onClickPoint as never} onUnhover={onUnhoverPoint as never} />;
  return (
    <div className={`border border-line rounded-lg p-1 bg-surface-raised ${fill ? 'h-full flex flex-col' : ''}`} data-testid={testId} data-fill={fill ? 'yes' : 'no'} data-regions={view.hasRegions ? 'yes' : 'no'} data-hidden={hide ? 'yes' : 'no'} data-vol-capped={shownCap?.capped ? 'yes' : 'no'} data-ticks={ticks.tickvals.length} data-highlights={highlights.map((h) => h.name).join('|')}>
      {header}
      {fill
        // The plot is absolute: it never pushes the card, the card (stretched by the grid row) sizes it.
        ? <div ref={plotBox} className="relative flex-1 min-h-[440px] min-[1100px]:min-h-[300px]" data-testid={`${testId}-plot`}>{plot}</div>
        : plot}
      {caption.length > 0 && (
        <div className="px-2 pb-1 text-[11px] text-fg-muted space-y-0.5" data-testid="eq-surface-caption">
          {caption.map((c) => <div key={c}>{c}</div>)}
        </div>
      )}
    </div>
  );
}

/**
 * The same grid as a heatmap: expiries (on their time axis) × strikes, vols in
 * percent; extrapolated nodes greyed out (or left out when hidden). Clicking
 * a cell locks the slices like a click on the 3D surface.
 */
export function GridHeatmap({
  view,
  hideExtrapolation,
  strikeTitle = 'Strike',
  strikeHover = 'K',
  onClickPoint,
  header,
  testId = 'eq-surface-heatmap',
}: {
  view: SurfaceView;
  hideExtrapolation: boolean;
  strikeTitle?: string;
  strikeHover?: string;
  onClickPoint?: (event: unknown) => void;
  header?: ReactNode;
  testId?: string;
}) {
  const ticks = useMemo(() => expiryTicks(view.rows.map((r) => ({ expiry: r.expiry, time: r.time }))), [view]);
  const data = useMemo(() => {
    const pct = (rows: Array<Array<number | null>>) => rows.map((r) => r.map((v) => (v === null || !Number.isFinite(v) ? null : v * 100)));
    const y = view.rows.map((r) => r.time);
    const text = view.rows.map((r) => view.strikes.map(() => longDate(r.expiry)));
    const traces: Array<Record<string, unknown>> = [{
      type: 'heatmap',
      name: view.hasRegions ? 'fitted' : 'surface',
      x: view.strikes,
      y,
      z: pct(view.hasRegions ? view.fitted : view.all),
      text,
      colorscale: TURBO_SCALE,
      colorbar: { title: { text: 'Vol (%)' }, thickness: 10 },
      hovertemplate: `${strikeHover}=%{x}<br>%{text}<br>vol=%{z:.3f}%<extra></extra>`,
    }];
    if (view.hasRegions && !hideExtrapolation) {
      const extrap = view.all.map((row, i) => row.map((v, k) => (view.status[i][k] === 'extrapolated' && Number.isFinite(v) ? v * 100 : null)));
      traces.push({
        type: 'heatmap',
        name: 'extrapolated (no quotes)',
        x: view.strikes,
        y,
        z: extrap,
        text,
        colorscale: [[0, EXTRAPOLATED_COLOR], [1, EXTRAPOLATED_COLOR]],
        showscale: false,
        opacity: 0.55,
        hovertemplate: `extrapolated<br>${strikeHover}=%{x}<br>%{text}<br>vol=%{z:.3f}%<extra></extra>`,
      });
    }
    return traces;
  }, [view, hideExtrapolation, strikeHover]);
  const revision = useDatasetRevision(view.strikes, view.rows.map((r) => r.expiry), view.all);
  const layout = useMemo(() => ({
    uirevision: revision,
    height: 440,
    autosize: true,
    margin: { l: 60, r: 10, t: 10, b: 45 },
    xaxis: { title: { text: strikeTitle } },
    yaxis: { title: { text: 'Expiry' }, tickmode: 'array', tickvals: ticks.tickvals, ticktext: ticks.ticktext },
  }), [revision, ticks, strikeTitle]);
  return (
    <div className="border border-line rounded-lg p-1 bg-surface-raised h-full flex flex-col" data-testid={testId} data-rows={view.rows.length} data-cols={view.strikes.length}>
      {header}
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} onClick={onClickPoint as never} />
    </div>
  );
}

/**
 * The surface as the checks read it: model vols at the quoted (strike,
 * time) points as a triangulated mesh, quotes outside the bid/ask and the
 * arbitrage findings as markers.
 */
export function QuotePointsSurface3D({
  points,
  markers = [],
  height = 440,
}: {
  /** `expiry` (ISO date) on the points gives the time axis date ticks and the hover its date. */
  points: Array<{ strike: number; time: number; vol: number; expiry?: string }>;
  markers?: Marker3D[];
  height?: number;
}) {
  // Camera survives re-renders and the marker toggles; new points reset it.
  const uirevision = useDatasetRevision(points);
  const ticks = useMemo(() => {
    const dated = points.filter((p) => p.expiry).map((p) => ({ expiry: p.expiry as string, time: p.time }));
    return dated.length > 0 ? expiryTicks(dated) : null;
  }, [points]);
  const data = useMemo(() => [
    {
      type: 'mesh3d',
      x: points.map((p) => p.strike),
      y: points.map((p) => p.time),
      z: points.map((p) => p.vol * 100),
      intensity: points.map((p) => p.vol * 100),
      colorscale: TURBO_SCALE,
      showscale: false,
      opacity: 0.85,
      delaunayaxis: 'z',
      text: points.map((p) => (p.expiry ? longDate(p.expiry) : '')),
      hovertemplate: 'K=%{x}<br>%{text} (T=%{y:.3f}y)<br>model vol=%{z:.3f}%<extra></extra>',
    },
    ...(markers.length > 0
      ? [{
        type: 'scatter3d',
        mode: 'markers',
        x: markers.map((m) => m.x),
        y: markers.map((m) => m.y),
        z: markers.map((m) => m.z * 100),
        text: markers.map((m) => m.text),
        marker: { size: markers.map((m) => (m.color === ERROR_MARK ? 2.5 : 7)), color: markers.map((m) => m.color), symbol: 'diamond' },
        hovertemplate: '%{text}<extra></extra>',
      }]
      : []),
  ], [points, markers]);
  const layout = useMemo(() => ({
    uirevision,
    height,
    autosize: true,
    margin: { l: 0, r: 0, t: 10, b: 0 },
    showlegend: false,
    scene: {
      uirevision,
      xaxis: { title: { text: 'Strike' } },
      yaxis: ticks
        ? { title: { text: 'Expiry' }, tickmode: 'array', tickvals: ticks.tickvals, ticktext: ticks.ticktext }
        : { title: { text: 'T (years)' } },
      zaxis: { title: { text: 'Vol (%)' } },
    },
  }), [uirevision, height, ticks]);
  return (
    <div className="border border-line rounded-lg p-1 bg-surface-raised" data-testid="eq-validate-3d">
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} />
    </div>
  );
}
