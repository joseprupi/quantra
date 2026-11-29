// Chart look of the commodity pages: the portal's dark cards (the same ink,
// grid and hover colours as the vol workbench's validation charts) and one
// colour + one marker shape per way a month was obtained, so the source reads
// without colour too.
import type { MonthSource } from '../../../lib/api/commodities';

export const INK = '#c2cbe0';
export const MUTED = '#99a6c0';
export const GRID = '#1d2635';
export const AXIS_LINE = '#334057';
export const ACCENT = '#b89352';
export const ACCENT_LIGHT = '#d1b07a';
export const STALE_OPACITY = 0.35;

/** Colour (theme status tokens) and Plotly marker symbol per month source. */
export const SOURCE_STYLE: Record<MonthSource, { color: string; symbol: string; label: string; help: string }> = {
  Quoted: { color: ACCENT_LIGHT, symbol: 'circle', label: 'Quoted', help: 'A futures price you entered.' },
  Basis: { color: '#f0abfc', symbol: 'star', label: 'Basis', help: 'The base contract price plus a basis quote.' },
  Solved: { color: '#6ee7b7', symbol: 'diamond', label: 'Solved', help: 'Determined by the average quotes alone.' },
  Assumed: { color: '#fcd34d', symbol: 'square', label: 'Assumed', help: 'Set by the rule (Flat or Smooth): the quotes leave it open.' },
  Interpolated: { color: '#93c5fd', symbol: 'circle-open', label: 'Interpolated', help: 'No quote touches it: read between determined months.' },
  Extrapolated: { color: '#fca5a5', symbol: 'triangle-up-open', label: 'Extrapolated', help: 'Beyond the determined months: the nearest one, held flat.' },
};

/** The base strip and the basis bars of a basis contract. */
export const BASE_COLOR = '#7dd3fc';
export const BASIS_BAR_COLOR = 'rgba(240,171,252,0.35)';

export const RULE_COLORS:Record<'Flat' | 'Smooth', string> = { Flat: '#fcd34d', Smooth: '#6ee7b7' };

export const axis = (title: string, extra: Record<string, unknown> = {}) => ({
  title: { text: title, font: { size: 11, color: MUTED } },
  gridcolor: GRID,
  linecolor: AXIS_LINE,
  zerolinecolor: AXIS_LINE,
  tickfont: { size: 10, color: INK },
  ...extra,
});

export const baseLayout = (height: number, extra: Record<string, unknown> = {}) => ({
  height,
  autosize: true,
  paper_bgcolor: 'rgba(0,0,0,0)',
  plot_bgcolor: 'rgba(0,0,0,0)',
  font: { color: INK, size: 11 },
  margin: { l: 56, r: 12, t: 12, b: 44 },
  hoverlabel: { bgcolor: '#0d1117', bordercolor: AXIS_LINE, font: { color: '#f4f7fc', size: 11 } },
  legend: { orientation: 'h', y: -0.22, font: { size: 10, color: INK } },
  ...extra,
});

/**
 * Diverging scale for sensitivities, symmetric around 0 (zmin = -zmax): deep
 * blue for the most negative, a neutral slate grey (visibly not the card) for
 * 0, deep red for the most positive. Empty cells (no sensitivity) stay
 * transparent. Both ends are dark enough for white cell text.
 */
export const DIVERGING: Array<[number, string]> = [
  [0, '#1d4ed8'],
  [0.5, '#3a4357'],
  [1, '#b91c1c'],
];

/** A cell's text: 0 and ±1 exactly, else three significant digits. */
export function formatCell(v: number): string {
  if (Math.abs(v) < 5e-13) return '0';
  if (Math.abs(Math.abs(v) - 1) < 5e-13) return v > 0 ? '1' : '-1';
  return String(Number(v.toPrecision(3)));
}

/** Show the value inside each cell up to this many cells (above: on hover only). */
export const HEATMAP_TEXT_CELLS = 600;

/** The portal's reading of `max_sensitivity` (a convention of the portal, not of the engine). */
export function fragilityLabel(maxSensitivity: number | null | undefined): { label: 'stable' | 'sensitive' | 'fragile'; tone: 'ok' | 'warn' | 'error' } | null {
  if (maxSensitivity === null || maxSensitivity === undefined || !Number.isFinite(maxSensitivity)) return null;
  const v = Math.abs(maxSensitivity);
  if (v <= 10) return { label: 'stable', tone: 'ok' };
  if (v <= 100) return { label: 'sensitive', tone: 'warn' };
  return { label: 'fragile', tone: 'error' };
}

export const FRAGILITY_HELP =
  'Largest change of a built month price per unit change of one quote. The labels are a convention of this portal, not of the engine: up to 10 stable, 10 to 100 sensitive, above 100 fragile.';
