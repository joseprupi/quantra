/**
 * Residuals of a fitted surface against the quotes it was fitted on, the
 * same summary for both asset classes: residual = model vol − quote vol per
 * node, RMSE, the largest misses, an RMSE per (row, column) cell and the ATM
 * error per expiry. Equity nodes come from the engine's validate fit (one per
 * quote); swaption nodes from sampling the surface at the cube's nodes.
 * Pure arithmetic on numbers the engine returned.
 */

export interface ResidualNode {
  /** Row of the heatmap / ATM chart: the expiry (label, and years for ordering). */
  row: string;
  rowTime: number;
  /** Column of the heatmap: the swaption tenor, or the equity moneyness bucket. */
  col: string;
  /** Strike label of the node ("ATM", "+50 bp", "K 2500"). */
  strike: string;
  /** True for the ATM node of its smile (the ATM term-structure chart). */
  atm: boolean;
  quote: number;
  model: number | null;
}

export interface ResidualStats {
  n: number;
  /** Nodes the surface could not be read at. */
  missing: number;
  rmse: number | null;
  maxAbs: number | null;
  mean: number | null;
  worst: Array<ResidualNode & { residual: number }>;
  /** RMSE per (row, col): rows and cols in order. */
  cells: { rows: string[]; cols: string[]; rmse: Array<Array<number | null>> };
  /** ATM residual per row, one series per column. */
  atm: Array<{ col: string; x: number[]; rows: string[]; y: number[] }>;
}

export function residualStats(nodes: ResidualNode[], worstN = 10): ResidualStats {
  const withRes = nodes
    .filter((n) => n.model !== null && Number.isFinite(n.model) && Number.isFinite(n.quote))
    .map((n) => ({ ...n, residual: (n.model as number) - n.quote }));
  const n = withRes.length;
  const sq = withRes.reduce((s, x) => s + x.residual * x.residual, 0);
  const rows = Array.from(new Map(nodes.map((x) => [x.row, x.rowTime])).entries()).sort((a, b) => a[1] - b[1]).map(([r]) => r);
  const cols = Array.from(new Set(nodes.map((x) => x.col)));
  const rmse = rows.map((r) => cols.map((c) => {
    const xs = withRes.filter((x) => x.row === r && x.col === c);
    return xs.length ? Math.sqrt(xs.reduce((s, x) => s + x.residual * x.residual, 0) / xs.length) : null;
  }));
  const atm = cols.map((c) => {
    const pts = withRes.filter((x) => x.atm && x.col === c).sort((a, b) => a.rowTime - b.rowTime);
    return { col: c, x: pts.map((p) => p.rowTime), rows: pts.map((p) => p.row), y: pts.map((p) => p.residual) };
  }).filter((s) => s.x.length > 0);
  return {
    n,
    missing: nodes.length - n,
    rmse: n ? Math.sqrt(sq / n) : null,
    maxAbs: n ? Math.max(...withRes.map((x) => Math.abs(x.residual))) : null,
    mean: n ? withRes.reduce((s, x) => s + x.residual, 0) / n : null,
    worst: [...withRes].sort((a, b) => Math.abs(b.residual) - Math.abs(a.residual)).slice(0, worstN),
    cells: { rows, cols, rmse },
    atm,
  };
}

/** Moneyness bucket labels from band edges: "< 0.80", "0.80–0.90", …, "≥ 1.20". */
export function moneynessBucket(m: number, edges: readonly number[]): string {
  const f = (x: number) => x.toFixed(2);
  if (edges.length === 0) return 'all';
  if (m < edges[0]) return `< ${f(edges[0])}`;
  for (let i = 1; i < edges.length; i++) if (m < edges[i]) return `${f(edges[i - 1])}–${f(edges[i])}`;
  return `≥ ${f(edges[edges.length - 1])}`;
}

/**
 * Equity residual nodes from the engine's validate fit (one per quote):
 * row = expiry, column = moneyness bucket (K/F), ATM = the quote nearest
 * K/F = 1 on its expiry. Quotes without a market or model vol are skipped
 * (the engine reports why in the fit table).
 */
export function fitResidualNodes(
  quotes: Array<{ expiry: string; time?: number; strike: number; moneyness?: number; market_vol?: number; model_vol?: number }> | null | undefined,
  edges: readonly number[],
): ResidualNode[] {
  const usable = (quotes ?? []).filter((q) => typeof q.market_vol === 'number' && Number.isFinite(q.market_vol));
  const atmByExpiry = new Map<string, number>();
  usable.forEach((q, i) => {
    if (typeof q.moneyness !== 'number') return;
    const cur = atmByExpiry.get(q.expiry);
    if (cur === undefined || Math.abs((usable[cur].moneyness as number) - 1) > Math.abs(q.moneyness - 1)) atmByExpiry.set(q.expiry, i);
  });
  return usable.map((q, i) => ({
    row: q.expiry,
    rowTime: typeof q.time === 'number' ? q.time : Number.NaN,
    col: typeof q.moneyness === 'number' ? moneynessBucket(q.moneyness, edges) : 'all',
    strike: `K ${q.strike}`,
    atm: atmByExpiry.get(q.expiry) === i,
    quote: q.market_vol as number,
    model: typeof q.model_vol === 'number' && Number.isFinite(q.model_vol) ? q.model_vol : null,
  }));
}
