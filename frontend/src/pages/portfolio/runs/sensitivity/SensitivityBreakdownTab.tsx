// A sensitivity run's deltas summed by curve, sub-book, product or currency:
// a bar chart (largest in size first) and a table. Deltas stay in the trades'
// currency (no FX conversion); a bucket that holds trades in several
// currencies has one row per currency.
import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Card } from '../../../../components/ui/Field';
import ErrorBanner from '../../../../components/ui/ErrorBanner';
import type { SensitivityGroupBy, SensitivityRow } from '../../../../lib/api/sensitivities';
import { productLabel } from '../../../../lib/portfolio/products';
import { Delta, DeltaBars, TH, useAllSensitivityRows } from './sensitivityUi';

export type BreakdownGroup = Extract<SensitivityGroupBy, 'curve' | 'sub_book' | 'product' | 'currency'>;
export const BREAKDOWN_GROUPS: Array<{ group: BreakdownGroup; label: string }> = [
  { group: 'curve', label: 'Curve' },
  { group: 'sub_book', label: 'Sub-book' },
  { group: 'product', label: 'Product' },
  { group: 'currency', label: 'Currency' },
];
export const BREAKDOWN_PARAM = 'by';

export function breakdownLabel(r: SensitivityRow, group: BreakdownGroup): string {
  if (group === 'curve') return r.curve_name || (r.curve_id ? `Curve ${r.curve_id.slice(0, 8)}` : '—');
  if (group === 'sub_book') return r.book_name || r.name || (r.book_id ? `Book ${r.book_id.slice(0, 8)}` : r.key ? `Book ${r.key.slice(0, 8)}` : '—');
  if (group === 'product') return productLabel(r.product_kind ?? r.key ?? '') || r.name || '—';
  return r.currency || r.key || '—';
}

export default function SensitivityBreakdownTab({ runId, reloadKey, bumpBp }: { runId: string; reloadKey: unknown; bumpBp: number | null }) {
  const [params, setParams] = useSearchParams();
  const raw = params.get(BREAKDOWN_PARAM);
  const group: BreakdownGroup = BREAKDOWN_GROUPS.some(g => g.group === raw) ? (raw as BreakdownGroup) : 'curve';
  const { rows, error } = useAllSensitivityRows(runId, { groupBy: group }, reloadKey);
  const sorted = useMemo(() => [...(rows ?? [])].sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0)), [rows]);
  const currencies = useMemo(() => [...new Set(sorted.map(r => r.currency ?? ''))], [sorted]);
  const oneCcy = currencies.length === 1;
  const per = bumpBp != null ? `per ${bumpBp} bp` : 'per bump';

  const setGroup = (g: BreakdownGroup) =>
    setParams(prev => {
      const p = new URLSearchParams(prev);
      if (g === 'curve') p.delete(BREAKDOWN_PARAM);
      else p.set(BREAKDOWN_PARAM, g);
      return p;
    });

  const groupLabel = BREAKDOWN_GROUPS.find(g => g.group === group)!.label;
  return (
    <div className="space-y-4" data-testid="sensitivity-breakdown">
      <div className="flex flex-wrap gap-1" role="tablist" aria-label="Group by">
        {BREAKDOWN_GROUPS.map(g => (
          <button
            key={g.group}
            type="button"
            role="tab"
            aria-selected={g.group === group}
            onClick={() => setGroup(g.group)}
            className={`rounded-lg border px-3 py-1 text-xs font-medium ${g.group === group ? 'border-accent bg-surface-sunken text-fg' : 'border-line text-fg-muted hover:text-fg'}`}
            data-testid={`breakdown-${g.group}`}
          >
            By {g.label.toLowerCase()}
          </button>
        ))}
      </div>
      {error ? <ErrorBanner error={error} title="Could not read the sensitivities" /> : null}
      {!rows && !error ? (
        <p className="text-sm text-fg-muted" role="status">
          Reading…
        </p>
      ) : null}
      {rows ? (
        <Card title={`Delta by ${groupLabel.toLowerCase()}`} description={`Sum of the trades' deltas ${per}, in each trade's currency (no FX conversion).`}>
          {rows.length === 0 ? (
            <p className="text-sm text-fg-muted">No sensitivity yet.</p>
          ) : (
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              <DeltaBars
                items={sorted.map(r => ({ label: `${breakdownLabel(r, group)}${oneCcy || group === 'currency' ? '' : ` (${r.currency ?? '—'})`}`, delta: r.delta }))}
                chartKey={group}
                unit={oneCcy ? currencies[0] || 'trade ccy' : 'trade ccy'}
                testId={`breakdown-chart-${group}`}
              />
              <div className="overflow-x-auto rounded-lg border border-line">
                <table className="w-full text-sm" data-testid={`breakdown-table-${group}`}>
                  <thead>
                    <tr className="border-b border-line bg-surface-sunken">
                      <th scope="col" className={`${TH} text-left`}>{groupLabel}</th>
                      {group !== 'currency' ? (
                        <th scope="col" className={`${TH} text-left`}>
                          Ccy
                        </th>
                      ) : null}
                      <th scope="col" className={`${TH} text-right`}>Trades</th>
                      <th scope="col" className={`${TH} text-right`}>Delta</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sorted.map((r, i) => (
                      <tr key={`${breakdownLabel(r, group)}:${r.currency ?? ''}:${i}`} className="border-b border-line-subtle last:border-0" data-testid="breakdown-row">
                        <td className="px-3 py-2 text-fg">{breakdownLabel(r, group)}</td>
                        {group !== 'currency' ? <td className="px-3 py-2 text-fg-secondary">{r.currency ?? '—'}</td> : null}
                        <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">{r.trades == null ? '—' : r.trades.toLocaleString('en-US')}</td>
                        <td className="px-3 py-2 text-right">
                          <Delta value={r.delta} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Card>
      ) : null}
    </div>
  );
}
