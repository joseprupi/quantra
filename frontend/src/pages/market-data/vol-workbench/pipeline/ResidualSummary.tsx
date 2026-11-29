// The residual summary of the Validate step, the same block for swaption and
// equity surfaces: RMSE / largest miss / mean, an RMSE heatmap per
// (expiry, tenor-or-bucket), the largest misses and the ATM error per expiry.
// Residual = model vol − quote vol, shown in the unit given (bp of normal
// vol, or vol points).
import { useMemo } from 'react';
import { SmileChart, type LineSeries } from '../equity/charts';
import { residualStats, type ResidualNode } from './residuals';

const PALETTE = ['#2563eb', '#16a34a', '#d97706', '#9333ea', '#f87171', '#0891b2', '#4b5563', '#db2777'];

export interface ResidualUnit {
  /** Multiplier from decimal vol to the display unit (1e4 bp, 100 vol points). */
  scale: number;
  label: string;
}

export const BP_UNIT: ResidualUnit = { scale: 1e4, label: 'bp' };
export const PTS_UNIT: ResidualUnit = { scale: 100, label: 'vol pts' };

export default function ResidualSummary({
  nodes,
  unit,
  colTitle,
  testId,
  caption,
}: {
  nodes: ResidualNode[];
  unit: ResidualUnit;
  /** Heading of the heatmap columns ("Tenor", "Moneyness K/F"). */
  colTitle: string;
  testId: string;
  caption?: string;
}) {
  const stats = useMemo(() => residualStats(nodes), [nodes]);
  const f = (v: number | null | undefined, d = 2) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    const x = v * unit.scale;
    // No "-0.00": a value that rounds to zero is shown as zero.
    return (Math.abs(x) < 0.5 * 10 ** -d ? 0 : x).toFixed(d);
  };
  const maxCell = Math.max(1e-12, ...stats.cells.rmse.flat().filter((v): v is number => v !== null));
  const atmLines = useMemo<LineSeries[]>(
    // SmileChart draws decimal vols in percent: pass residual × scale / 100 so the axis reads in the unit.
    () => stats.atm.map((s, i) => ({ name: s.col, x: s.x, y: s.y.map((r) => (r * unit.scale) / 100), color: PALETTE[i % PALETTE.length], text: s.rows })),
    [stats, unit],
  );
  return (
    <div className="space-y-3" data-testid={testId} data-n={stats.n} data-rmse={stats.rmse ?? ''}>
      <div className="flex flex-wrap gap-4 text-xs text-fg-secondary">
        <span>nodes <b data-testid={`${testId}-n`}>{stats.n}</b>{stats.missing > 0 ? ` (${stats.missing} not read)` : ''}</span>
        <span>RMSE <b data-testid={`${testId}-rmse`}>{f(stats.rmse)}</b> {unit.label}</span>
        <span>largest miss <b>{f(stats.maxAbs)}</b> {unit.label}</span>
        <span>mean <b>{f(stats.mean)}</b> {unit.label}</span>
      </div>
      {caption && <div className="text-[11px] text-fg-muted">{caption}</div>}
      <div className="grid grid-cols-1 min-[1100px]:grid-cols-2 gap-3">
        <div className="border border-line rounded-lg p-2 overflow-x-auto" data-testid={`${testId}-heatmap`}>
          <div className="text-xs font-medium text-fg mb-1">RMSE per expiry × {colTitle.toLowerCase()} ({unit.label})</div>
          <table className="text-xs tabular-nums">
            <thead>
              <tr>
                <th className="px-2 py-1 text-left text-fg-secondary font-medium">Expiry</th>
                {stats.cells.cols.map((c) => <th key={c} className="px-2 py-1 text-right text-fg-secondary font-medium">{c}</th>)}
              </tr>
            </thead>
            <tbody>
              {stats.cells.rows.map((r, i) => (
                <tr key={r} className="border-t border-line-subtle">
                  <td className="px-2 py-1">{r}</td>
                  {stats.cells.rmse[i].map((v, j) => (
                    <td
                      key={j}
                      className="px-2 py-1 text-right"
                      style={v === null ? undefined : { backgroundColor: `rgba(220, 38, 38, ${Math.min(0.6, (v / maxCell) * 0.6)})` }}
                      data-testid={`${testId}-cell-${i}-${j}`}
                    >
                      {f(v)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="border border-line rounded-lg p-2 overflow-x-auto" data-testid={`${testId}-worst`}>
          <div className="text-xs font-medium text-fg mb-1">Largest misses</div>
          <table className="w-full text-xs tabular-nums">
            <thead>
              <tr>
                {['Expiry', colTitle, 'Strike', `Quote`, 'Model', `Residual (${unit.label})`].map((h) => <th key={h} className="px-2 py-1 text-left text-fg-secondary font-medium">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {stats.worst.map((w, i) => (
                <tr key={i} className="border-t border-line-subtle">
                  <td className="px-2 py-1">{w.row}</td>
                  <td className="px-2 py-1">{w.col}</td>
                  <td className="px-2 py-1">{w.strike}</td>
                  <td className="px-2 py-1">{f(w.quote, 3)}</td>
                  <td className="px-2 py-1">{f(w.model, 3)}</td>
                  <td className={`px-2 py-1 ${w.residual > 0 ? 'text-warn' : 'text-info'}`}>{f(w.residual)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="text-[11px] text-fg-muted mt-1">Quote and model in {unit.label === 'bp' ? 'bp of normal vol' : 'vol percent'}; residual = model − quote.</div>
        </div>
      </div>
      {atmLines.length > 0 && (
        <div data-testid={`${testId}-atm`} data-series={atmLines.length}>
          <SmileChart
            title={`ATM error per expiry (model − quote, ${unit.label})`}
            lines={atmLines}
            xTitle="Expiry (years)"
            xHover="T"
            yTitle={`Residual (${unit.label})`}
            testId={`${testId}-atm-chart`}
            height={240}
            uirevision={`${testId}|atm|${stats.n}`}
          />
        </div>
      )}
    </div>
  );
}
