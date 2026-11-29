// Plotly keeps a user's zoom / pan / camera across Plotly.react calls only
// when `layout.uirevision` stays the same; react-plotly re-calls Plotly.react
// whenever the `data`, `layout` or `config` object identity changes. So every
// chart of the workbench (1) memoises its data and layout on the dataset they
// draw and (2) sets a uirevision that changes only when that dataset does.
import { useRef } from 'react';

/** Shared plotly config (one object: a new one per render would redraw the figure). */
export const PLOT_CONFIG = Object.freeze({ displaylogo: false, responsive: true });

/**
 * A plotly `uirevision` that changes only when one of `deps` changes identity
 * (Object.is): pass the response blocks / dataset ids the chart draws, never
 * objects rebuilt on every render.
 */
export function useDatasetRevision(...deps: unknown[]): string {
  const ref = useRef<{ deps: unknown[]; n: number } | null>(null);
  const prev = ref.current;
  if (!prev || prev.deps.length !== deps.length || prev.deps.some((d, i) => !Object.is(d, deps[i]))) {
    ref.current = { deps, n: (prev?.n ?? 0) + 1 };
  }
  return `ds-${ref.current!.n}`;
}
