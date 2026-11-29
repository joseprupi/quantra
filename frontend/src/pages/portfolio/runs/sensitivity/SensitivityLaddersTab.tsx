// The ladders of a sensitivity run: per curve, a bar per pillar (the book's
// delta for a bump of that quote alone, signed, pillars in maturity order)
// and the parallel sum (every pillar of the curve, as a number). A parallel
// run has no pillars: one bar per curve.
import { useMemo, useState } from 'react';
import { Card } from '../../../../components/ui/Field';
import ErrorBanner from '../../../../components/ui/ErrorBanner';
import { laddersByCurve, pillarLabel, type SensitivityCurveTotal, type SensitivityMode } from '../../../../lib/api/sensitivities';
import { Delta, DeltaBars, LadderChart, TH, useAllSensitivityRows } from './sensitivityUi';

export default function SensitivityLaddersTab({
  runId,
  mode,
  parallel,
  reloadKey,
  bumpBp,
}: {
  runId: string;
  mode: SensitivityMode | null;
  /** The summary's parallel sum per curve and currency (preferred over the sum of the bars). */
  parallel: SensitivityCurveTotal[] | null | undefined;
  reloadKey: unknown;
  bumpBp: number | null;
}) {
  const isParallel = mode === 'parallel';
  const { rows, error, truncated } = useAllSensitivityRows(runId, { groupBy: isParallel ? 'curve' : 'pillar' }, reloadKey);
  const ladders = useMemo(() => (rows && !isParallel ? laddersByCurve(rows) : []), [rows, isParallel]);
  const [curve, setCurve] = useState('');
  const per = bumpBp != null ? `per ${bumpBp} bp` : 'per bump';

  if (error) return <ErrorBanner error={error} title="Could not read the sensitivities" />;
  if (!rows)
    return (
      <p className="text-sm text-fg-muted" role="status">
        Reading the sensitivities…
      </p>
    );
  if (!rows.length) return <p className="text-sm text-fg-muted" data-testid="ladders-empty">No sensitivity yet: it appears as the bumped quotes are valued.</p>;

  if (isParallel) {
    return (
      <Card title="Parallel delta by curve" description={`Every quote of a curve bumped together; delta in the trades' currency ${per}.`}>
        <DeltaBars
          items={rows.map(r => ({ label: `${r.curve_name ?? r.curve_id ?? '—'}${r.currency ? ` (${r.currency})` : ''}`, delta: r.delta }))}
          chartKey="parallel"
          unit={rows.every(r => r.currency === rows[0].currency) ? (rows[0].currency ?? '') : 'trade ccy'}
          testId="ladders-parallel-chart"
        />
      </Card>
    );
  }

  const parallelOf = (id: string, ccy: string | null) => parallel?.find(p => p.curve_id === id && (p.currency ?? null) === ccy)?.parallel_sum ?? null;
  const shown = curve ? ladders.filter(l => l.key === curve) : ladders;
  return (
    <div className="space-y-4" data-testid="ladders">
      {truncated ? <p className="text-xs text-warn">More pillars than the page shows: the export holds every row.</p> : null}
      {ladders.length > 1 ? (
        <label className="flex items-center gap-2 text-xs text-fg-muted">
          Curve
          <select
            value={curve}
            onChange={e => setCurve(e.target.value)}
            className="rounded-lg border border-line-strong bg-surface-sunken px-2.5 py-1.5 text-sm text-fg focus:border-accent focus:outline-none"
            data-testid="ladders-curve"
          >
            <option value="">All ({ladders.length})</option>
            {ladders.map(l => (
              <option key={l.key} value={l.key}>
                {l.curveName}
                {l.currency ? ` (${l.currency})` : ''}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {shown.map(l => {
        const sum = parallelOf(l.curveId, l.currency) ?? l.sum;
        const unit = l.currency ?? 'trade ccy';
        return (
          <Card
            key={l.key}
            title={`${l.curveName}${l.currency ? ` · ${l.currency}` : ''}`}
            description={`${l.rows.length} ${l.rows.length === 1 ? 'pillar' : 'pillars'} · delta in ${unit} ${per}`}
            actions={
              <span className="text-right text-xs text-fg-muted" data-testid="ladder-parallel">
                Parallel sum <Delta value={sum} currency={l.currency} testId="ladder-parallel-value" />
              </span>
            }
          >
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-3" data-testid="ladder" data-curve-name={l.curveName} data-currency={l.currency ?? ''}>
              <div className="xl:col-span-2">
                <LadderChart rows={l.rows} curveKey={l.key} unit={unit} />
              </div>
              <div className="max-h-72 overflow-auto rounded-lg border border-line">
                <table className="w-full text-xs" data-testid="ladder-table">
                  <thead>
                    <tr className="border-b border-line bg-surface-sunken">
                      <th scope="col" className={`${TH} text-left`}>Pillar</th>
                      <th scope="col" className={`${TH} text-left`}>Quote</th>
                      <th scope="col" className={`${TH} text-right`}>Trades</th>
                      <th scope="col" className={`${TH} text-right`}>Delta</th>
                    </tr>
                  </thead>
                  <tbody>
                    {l.rows.map((r, i) => (
                      <tr key={`${r.quote_index ?? i}:${r.pillar ?? ''}`} className="border-b border-line-subtle last:border-0" data-testid="ladder-row">
                        <td className="px-3 py-1.5 text-fg">{pillarLabel(r)}</td>
                        <td className="max-w-[10rem] truncate px-3 py-1.5 text-fg-muted" title={r.quote_label ?? undefined}>
                          {r.quote_label ?? '—'}
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-fg-secondary">{r.trades == null ? '—' : r.trades.toLocaleString('en-US')}</td>
                        <td className="px-3 py-1.5 text-right">
                          <Delta value={r.delta} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </Card>
        );
      })}
    </div>
  );
}
