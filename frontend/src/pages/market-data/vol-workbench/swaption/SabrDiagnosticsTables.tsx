import type { SwaptionVolDiagnostics } from '../../../../lib/quantra-types';

/**
 * Per-node calibration results table for the SabrCalibrate diagnostics
 * block: one row per (expiry, tenor) node with the node's ATM forward, ATM
 * market vol, the four calibrated SABR parameters and the per-node fit RMSE.
 * Forward and ATM vol render in percent; parameters render raw at 4 decimal
 * places; RMSE renders in basis points.
 */
export function SabrPerNodeResultsTable({
  diagnostics,
  expiryLabels,
  tenorLabels,
}: {
  diagnostics: SwaptionVolDiagnostics;
  expiryLabels: string[];
  tenorLabels: string[];
}) {
  const calNE = diagnostics.n_expiries ?? expiryLabels.length;
  const calNT = diagnostics.n_tenors ?? tenorLabels.length;
  const at = (arr: number[] | undefined, idx: number): number =>
    typeof arr?.[idx] === 'number' ? (arr[idx] as number) : NaN;
  const fmtPct = (v: number, dp: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(dp)}%` : '-');
  const fmtParam = (v: number) => (Number.isFinite(v) ? v.toFixed(4) : '-');
  const fmtBp = (v: number) => (Number.isFinite(v) ? (v * 10000).toFixed(2) : '-');
  const rows: Array<{ key: string; cells: string[] }> = [];
  for (let i = 0; i < calNE; i += 1) {
    for (let j = 0; j < calNT; j += 1) {
      const n = i * calNT + j;
      rows.push({
        key: `node-${i}-${j}`,
        cells: [
          expiryLabels[i] ?? `${i}`,
          tenorLabels[j] ?? `${j}`,
          fmtPct(at(diagnostics.forward_per_node, n), 3),
          fmtPct(at(diagnostics.atm_vol_per_node, n), 2),
          fmtParam(at(diagnostics.alpha_per_node, n)),
          fmtParam(at(diagnostics.beta_per_node, n)),
          fmtParam(at(diagnostics.rho_per_node, n)),
          fmtParam(at(diagnostics.nu_per_node, n)),
          fmtBp(at(diagnostics.calibration?.per_node_rmse, n)),
        ],
      });
    }
  }
  const headers = ['Expiry', 'Tenor', 'Forward', 'ATM vol', 'α', 'β', 'ρ', 'ν', 'RMSE (bp)'];
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-medium text-fg-secondary">Per-node calibrated parameters</div>
      <div className="overflow-auto border border-line rounded">
        <table className="text-xs w-full" aria-label="Per-node SABR calibration results">
          <thead className="bg-surface">
            <tr>
              {headers.map((h, i) => (
                <th
                  key={`pn-h-${i}`}
                  className={`px-2 py-1 ${i < 2 ? 'text-left' : 'text-right'} text-fg-muted font-medium whitespace-nowrap`}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-t border-line-subtle">
                {r.cells.map((c, ci) => (
                  <td
                    key={`${r.key}-c-${ci}`}
                    className={`px-2 py-1 font-mono whitespace-nowrap ${ci < 2 ? 'text-left text-fg' : 'text-right text-fg'}`}
                  >
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Read-only matrix view used by the SabrCalibrate diagnostics block. Thin
 * wrapper around HeatmapTable that doesn't need the surfaceType plumbing —
 * the per-node calibration values are dimensionless (α, ρ, ν) or in bp
 * (RMSE), not σ values.
 */
export function CalibratedMatrixView({
  title,
  rows,
  cols,
  values,
  precision = 4,
  colorMode = 'sequential',
}: {
  title: string;
  rows: string[];
  cols: string[];
  values: number[][];
  precision?: number;
  colorMode?: 'sequential' | 'diverging';
}) {
  const flat = values.flat().filter((v) => Number.isFinite(v));
  const min = flat.length ? Math.min(...flat) : 0;
  const max = flat.length ? Math.max(...flat) : 1;
  const span = (max - min) || 1;
  const bucketColors = colorMode === 'diverging'
    ? ['#053061', '#2166ac', '#4393c3', '#92c5de', '#d1e5f0', '#f7f7f7', '#fddbc7', '#f4a582', '#d6604d', '#b2182b', '#67001f']
    : ['#f7fbff', '#e3eef9', '#cfe1f2', '#b8d2ea', '#98bddd', '#74a4cf', '#4e87bf', '#2f6ca9', '#1e528f', '#103b73', '#08285a'];
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-medium text-fg-secondary">{title}</div>
      <div className="overflow-auto border border-line rounded">
        <table className="text-xs w-full">
          <thead className="bg-surface">
            <tr>
              <th className="px-2 py-1 text-left text-fg-muted font-medium">Expiry \ Tenor</th>
              {cols.map((c, j) => <th key={`h-${j}`} className="px-2 py-1 text-right text-fg-muted font-medium">{c}</th>)}
            </tr>
          </thead>
          <tbody>
            {values.map((row, i) => (
              <tr key={`r-${i}`} className="border-t border-line-subtle">
                <td className="px-2 py-1 font-mono text-fg-secondary">{rows[i] || i}</td>
                {row.map((v, j) => {
                  const t = Number.isFinite(v)
                    ? (colorMode === 'diverging'
                      ? ((v + Math.max(Math.abs(min), Math.abs(max))) / (2 * Math.max(Math.abs(min), Math.abs(max)) || 1))
                      : (v - min) / span)
                    : 0;
                  const bucket = Math.max(0, Math.min(Math.round(t * (bucketColors.length - 1)), bucketColors.length - 1));
                  const bg = Number.isFinite(v) ? bucketColors[bucket] : '#f5f5f5';
                  // Pick the text color from the ACTUAL background luminance
                  // (the diverging palette is dark at BOTH ends, so a simple
                  // "high bucket = white" rule left dark-on-dark cells).
                  const r = parseInt(bg.slice(1, 3), 16) / 255;
                  const g = parseInt(bg.slice(3, 5), 16) / 255;
                  const b = parseInt(bg.slice(5, 7), 16) / 255;
                  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                  const fg = luminance < 0.5 ? '#ffffff' : '#0f172a';
                  return (
                    <td
                      key={`c-${i}-${j}`}
                      className="px-2 py-1 text-right font-mono"
                      style={{ backgroundColor: bg, color: fg }}
                    >
                      {Number.isFinite(v) ? v.toFixed(precision) : '—'}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
