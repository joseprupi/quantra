// A run's totals: NPV by product, by sub-book and by currency, each a bar
// chart (the book-currency NPV of every bucket) and a table (trades, priced /
// refused / failed, NPV in each trade currency, NPV in the book currency).
import { memo, useMemo } from 'react';
import Plot from 'react-plotly.js';
import { Card } from '../../../components/ui/Field';
import { PLOT_CONFIG } from '../../market-data/vol-workbench/plotRevision';
import { ACCENT_LIGHT, axis, baseLayout } from '../../market-data/commodities/chartStyle';
import { formatAmount, npvByCurrencyLines, type RunSummary, type SummaryBucket } from '../../../lib/api/runs';
import { productLabel } from '../../../lib/portfolio/products';

const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';
const NEGATIVE = '#93c5fd';

export type BucketDimension = 'product' | 'book' | 'currency';

export function bucketLabel(b: SummaryBucket, dim: BucketDimension): string {
  if (dim === 'product') return productLabel(b.key ?? '') || '—';
  if (dim === 'book') return b.name || (b.key ? `Book ${b.key.slice(0, 8)}` : '—');
  return b.key ?? '—';
}

/** The value a bar shows: the bucket's NPV in the book currency (null: none converts). One unit per chart. */
export function bucketBarValue(b: SummaryBucket): number | null {
  return b.npv_reporting != null && Number.isFinite(b.npv_reporting) ? b.npv_reporting : null;
}

const BucketChart = memo(function BucketChart({ buckets, dim, unit }: { buckets: SummaryBucket[]; dim: BucketDimension; unit: string }) {
  const bars = useMemo(
    () =>
      buckets
        .map(b => ({ label: bucketLabel(b, dim), value: bucketBarValue(b) }))
        .filter((b): b is { label: string; value: number } => b.value !== null)
        .sort((a, b) => Math.abs(b.value) - Math.abs(a.value)),
    [buckets, dim],
  );
  const data = useMemo(
    () => [
      {
        type: 'bar',
        orientation: 'h',
        y: bars.map(b => b.label),
        x: bars.map(b => b.value),
        marker: { color: bars.map(b => (b.value < 0 ? NEGATIVE : ACCENT_LIGHT)) },
        hovertemplate: `%{y}<br>%{x:,.2f} ${unit}<extra></extra>`,
      },
    ],
    [bars, unit],
  );
  const layout = useMemo(
    () =>
      baseLayout(Math.max(140, 34 * bars.length + 60), {
        uirevision: `${dim}`,
        showlegend: false,
        margin: { l: 150, r: 16, t: 8, b: 40 },
        xaxis: axis(`NPV (${unit})`, { tickformat: '~s' }),
        yaxis: axis('', { type: 'category', automargin: true, autorange: 'reversed' }),
      }),
    [bars.length, dim, unit],
  );
  if (bars.length === 0) return <p className="text-xs text-fg-muted">No NPV in {unit} to chart yet.</p>;
  return (
    <div data-testid={`summary-chart-${dim}`} data-bars={bars.length}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
    </div>
  );
});

function BucketTable({ buckets, dim, reporting }: { buckets: SummaryBucket[]; dim: BucketDimension; reporting: string }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-line">
      <table className="w-full text-sm" data-testid={`summary-table-${dim}`}>
        <thead>
          <tr className="border-b border-line bg-surface-sunken">
            <th scope="col" className={`${TH} text-left`}>{dim === 'product' ? 'Product' : dim === 'book' ? 'Book' : 'Currency'}</th>
            <th scope="col" className={`${TH} text-right`}>Trades</th>
            <th scope="col" className={`${TH} text-right`}>Valued</th>
            <th scope="col" className={`${TH} text-right`}>Not valued</th>
            <th scope="col" className={`${TH} text-right`}>NPV by trade currency</th>
            <th scope="col" className={`${TH} text-right`}>NPV ({reporting})</th>
          </tr>
        </thead>
        <tbody>
          {buckets.map(b => (
            <tr key={`${dim}:${b.key}`} className="border-b border-line-subtle last:border-0" data-testid="summary-row">
              <td className="px-3 py-2 text-fg">{bucketLabel(b, dim)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">{b.count.toLocaleString('en-US')}</td>
              <td className="px-3 py-2 text-right tabular-nums text-ok">{b.priced.toLocaleString('en-US')}</td>
              <td className={`px-3 py-2 text-right tabular-nums ${b.refused + b.failed + (b.timed_out ?? 0) ? 'text-warn' : 'text-fg-muted'}`}>
                {(b.refused + b.failed + (b.timed_out ?? 0)).toLocaleString('en-US')}
              </td>
              <td className="px-3 py-2 text-right font-mono text-xs text-fg-secondary">
                {npvByCurrencyLines(b.npv).map(l => (
                  <span key={l.currency} className="block whitespace-nowrap">
                    {formatAmount(l.value)} {l.currency}
                  </span>
                ))}
              </td>
              <td className="px-3 py-2 text-right font-mono text-xs text-fg">
                {b.npv_reporting == null ? '—' : formatAmount(b.npv_reporting)}
                {b.fx_missing ? <span className="block text-[11px] text-warn">{b.fx_missing.toLocaleString('en-US')} without FX</span> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function RunSummaryTab({ summary }: { summary: RunSummary | null }) {
  if (!summary) {
    return (
      <p className="text-sm text-fg-muted" role="status">
        Loading the totals…
      </p>
    );
  }
  const reporting = summary.reporting_currency ?? 'book currency';
  const sections: Array<{ dim: BucketDimension; title: string; description: string; buckets: SummaryBucket[] }> = [
    { dim: 'product', title: 'By product', description: 'Positions grouped by product.', buckets: summary.by_product ?? [] },
    { dim: 'book', title: 'By book', description: 'The valued book and every book below it.', buckets: summary.by_book ?? [] },
    { dim: 'currency', title: 'By currency', description: 'Grouped by the currency of each NPV; the bars are converted to the book currency with the snapshot’s FX spots.', buckets: summary.by_currency ?? [] },
  ];
  return (
    <div className="space-y-6" data-testid="run-summary">
      {summary.fx_missing ? (
        <p className="rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-warn">
          {summary.fx_missing.toLocaleString('en-US')} priced {summary.fx_missing === 1 ? 'position has' : 'positions have'} no FX rate to {reporting} in the snapshot: they are in
          the trade-currency totals, not in the {reporting} totals.
        </p>
      ) : null}
      {sections.map(s => (
        <Card key={s.dim} title={s.title} description={`${s.description} Bars: NPV in ${reporting}.`}>
          {s.buckets.length === 0 ? (
            <p className="text-sm text-fg-muted">No results yet.</p>
          ) : (
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              <BucketChart buckets={s.buckets} dim={s.dim} unit={reporting} />
              <BucketTable buckets={s.buckets} dim={s.dim} reporting={reporting} />
            </div>
          )}
        </Card>
      ))}
    </div>
  );
}
