// A report's P&L by sub-book, product, currency or counterparty: a bar per
// bucket split into its explain legs (stacked, in the reporting currency,
// largest P&L first, the 25 largest) and a table of every bucket (lines,
// explained / residual / excluded, P&L per trade currency, P&L and each leg in
// the reporting currency, and the cash settled, which is part of the carry). A bucket with a currency that has no FX rate has
// no reporting figures: it stays in the table with its own-currency P&L.
import { memo, useMemo, useState } from 'react';
import Plot from 'react-plotly.js';
import { PLOT_CONFIG } from '../../market-data/vol-workbench/plotRevision';
import { axis, baseLayout } from '../../market-data/commodities/chartStyle';
import {
  BREAKDOWN_DIMENSIONS,
  formatPnl,
  LEG_HELP,
  LEGS,
  stepLabel,
  type BreakdownBucket,
  type BreakdownDimension,
  type Leg,
  type PnlReport,
} from '../../../lib/api/pnl';
import { productLabel } from '../../../lib/portfolio/products';

const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';
export const CHART_BUCKETS = 25;

/** One colour per leg (distinct hues, readable on the dark card). */
export const LEG_COLOR: Record<Leg, string> = {
  carry: '#93c5fd',
  market: '#d1b07a',
  new: '#6ee7b7',
  removed: '#fca5a5',
  amended: '#f0abfc',
  residual: '#fcd34d',
  unpriced: '#64748b',
};

const DIM_LABEL: Record<BreakdownDimension, string> = {
  by_book: 'Sub-book',
  by_product: 'Product',
  by_currency: 'Currency',
  by_counterparty: 'Counterparty',
};

export function dimensionLabel(dim: BreakdownDimension): string {
  return DIM_LABEL[dim];
}

export function breakdownBucketLabel(b: BreakdownBucket, dim: BreakdownDimension): string {
  if (dim === 'by_product') return productLabel(b.key ?? '') || '—';
  if (dim === 'by_book') return b.name || (b.key ? `Book ${b.key.slice(0, 8)}` : '—');
  if (dim === 'by_counterparty') return b.name || b.key || 'No counterparty';
  return b.key ?? '—';
}

function ChartFootnote({ buckets, shown, unit }: { buckets: BreakdownBucket[]; shown: number; unit: string }) {
  const convertible = buckets.filter(b => b.legs_reporting && b.pnl_reporting !== null).length;
  const notes: string[] = [];
  if (convertible > shown) notes.push(`The ${shown} largest of ${convertible.toLocaleString('en-US')}; every bucket is in the table.`);
  if (convertible < buckets.length) notes.push(`${(buckets.length - convertible).toLocaleString('en-US')} without an FX rate to ${unit}: in the table only.`);
  return notes.length ? <p className="text-[11px] text-fg-muted">{notes.join(' ')}</p> : null;
}

const BreakdownChart = memo(function BreakdownChart({ buckets, dim, unit }: { buckets: BreakdownBucket[]; dim: BreakdownDimension; unit: string }) {
  const rows = useMemo(
    () =>
      buckets
        .filter(b => b.legs_reporting && b.pnl_reporting !== null)
        .sort((a, b) => Math.abs(b.pnl_reporting ?? 0) - Math.abs(a.pnl_reporting ?? 0))
        .slice(0, CHART_BUCKETS),
    [buckets],
  );
  const data = useMemo(() => {
    const labels = rows.map(b => breakdownBucketLabel(b, dim));
    const legs = LEGS.filter(leg => rows.some(b => Math.abs(b.legs_reporting?.[leg] ?? 0) > 0));
    const traces: unknown[] = legs.map(leg => ({
      type: 'bar',
      orientation: 'h',
      name: stepLabel(leg),
      y: labels,
      x: rows.map(b => b.legs_reporting?.[leg] ?? 0),
      marker: { color: LEG_COLOR[leg] },
      hovertemplate: `%{y}<br>${stepLabel(leg)}: %{x:,.2f} ${unit}<extra></extra>`,
    }));
    // The bucket's total as a marker, so the net reads next to its legs.
    traces.push({
      type: 'scatter',
      mode: 'markers',
      name: 'P&L',
      y: labels,
      x: rows.map(b => b.pnl_reporting),
      marker: { symbol: 'line-ns', size: 16, line: { width: 3, color: '#f4f7fc' }, color: '#f4f7fc' },
      hovertemplate: `%{y}<br>P&L: %{x:,.2f} ${unit}<extra></extra>`,
    });
    return traces;
  }, [rows, dim, unit]);
  const layout = useMemo(
    () =>
      baseLayout(Math.max(160, 30 * rows.length + 90), {
        uirevision: dim,
        barmode: 'relative',
        margin: { l: 170, r: 16, t: 8, b: 64 },
        xaxis: axis(`P&L (${unit})`, { tickformat: '~s', zeroline: true }),
        yaxis: axis('', { type: 'category', automargin: true, autorange: 'reversed' }),
      }),
    [rows.length, dim, unit],
  );
  if (rows.length === 0) return <p className="text-xs text-fg-muted">No bucket converts to {unit}: see the table for the P&L in each trade currency.</p>;
  return (
    <div data-testid={`pnl-breakdown-chart-${dim}`} data-bars={rows.length}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
      <ChartFootnote buckets={buckets} shown={rows.length} unit={unit} />
    </div>
  );
});

function BreakdownTable({ buckets, dim, unit }: { buckets: BreakdownBucket[]; dim: BreakdownDimension; unit: string }) {
  const [all, setAll] = useState(false);
  const shown = all ? buckets : buckets.slice(0, 50);
  const legs = LEGS.filter(leg => buckets.some(b => Math.abs(b.legs_reporting?.[leg] ?? 0) > 0));
  const hasCash = buckets.some(b => Math.abs(b.legs_reporting?.cash ?? 0) > 0);
  return (
    <div className="overflow-x-auto rounded-lg border border-line">
      <table className="w-full text-sm" data-testid={`pnl-breakdown-table-${dim}`}>
        <thead>
          <tr className="border-b border-line bg-surface-sunken">
            <th scope="col" className={`${TH} text-left`}>
              {DIM_LABEL[dim]}
            </th>
            <th scope="col" className={`${TH} text-right`}>
              Lines
            </th>
            <th scope="col" className={`${TH} text-right`} title="Explained / residual / excluded">
              Ok / res. / excl.
            </th>
            <th scope="col" className={`${TH} text-right`}>
              P&L ({unit})
            </th>
            {legs.map(leg => (
              <th key={leg} scope="col" className={`${TH} text-right`} title={LEG_HELP[leg]}>
                {stepLabel(leg)}
              </th>
            ))}
            {hasCash ? (
              <th scope="col" className={`${TH} text-right`} title={LEG_HELP.cash}>
                Cash (in carry)
              </th>
            ) : null}
            <th scope="col" className={`${TH} text-right`}>
              P&L by trade currency
            </th>
          </tr>
        </thead>
        <tbody>
          {shown.map(b => (
            <tr key={`${dim}:${b.key}`} className="border-b border-line-subtle last:border-0" data-testid="pnl-breakdown-row">
              <td className="px-3 py-2 text-fg">{breakdownBucketLabel(b, dim)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">{b.count.toLocaleString('en-US')}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-fg-secondary">
                <span className="text-ok">{b.ok.toLocaleString('en-US')}</span> / <span className={b.residual_count ? 'text-warn' : ''}>{b.residual_count.toLocaleString('en-US')}</span> /{' '}
                <span className={b.excluded ? 'text-error' : ''}>{b.excluded.toLocaleString('en-US')}</span>
              </td>
              <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs text-fg">
                {b.pnl_reporting === null ? <span className="text-warn">{b.fx_missing.toLocaleString('en-US')} without FX</span> : formatPnl(b.pnl_reporting)}
              </td>
              {legs.map(leg => (
                <td key={leg} className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs text-fg-secondary">
                  {b.legs_reporting ? formatPnl(b.legs_reporting[leg]) : '—'}
                </td>
              ))}
              {hasCash ? (
                <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs text-fg-muted" data-testid="pnl-breakdown-cash">
                  {b.legs_reporting ? formatPnl(b.legs_reporting.cash ?? 0) : '—'}
                </td>
              ) : null}
              <td className="px-3 py-2 text-right font-mono text-xs text-fg-secondary">
                {Object.entries(b.pnl_by_currency)
                  .sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]))
                  .map(([c, v]) => (
                    <span key={c} className="block whitespace-nowrap">
                      {formatPnl(v)} {c}
                    </span>
                  ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {buckets.length > shown.length ? (
        <button type="button" className="w-full border-t border-line px-3 py-2 text-xs text-accent hover:underline" onClick={() => setAll(true)}>
          Show all {buckets.length.toLocaleString('en-US')}
        </button>
      ) : null}
    </div>
  );
}

export default function PnlBreakdownTab({ report, dim, onDim }: { report: PnlReport; dim: BreakdownDimension; onDim: (d: BreakdownDimension) => void }) {
  const unit = report.reporting_currency ?? 'book currency';
  const buckets = report.breakdowns?.[dim] ?? [];
  return (
    <div className="space-y-4" data-testid="pnl-breakdowns">
      <div className="flex flex-wrap gap-1" role="tablist" aria-label="Break the P&L down by">
        {BREAKDOWN_DIMENSIONS.map(d => (
          <button
            key={d}
            type="button"
            role="tab"
            aria-selected={dim === d}
            onClick={() => onDim(d)}
            className={`rounded-full border px-3 py-1 text-xs ${dim === d ? 'border-accent bg-accent/10 text-fg' : 'border-line text-fg-muted hover:text-fg'}`}
            data-testid={`pnl-dim-${d}`}
          >
            {DIM_LABEL[d]} <span className="text-fg-muted">({(report.breakdowns?.[d] ?? []).length.toLocaleString('en-US')})</span>
          </button>
        ))}
      </div>
      {buckets.length === 0 ? (
        <p className="text-sm text-fg-muted">No lines.</p>
      ) : (
        <>
          <BreakdownChart buckets={buckets} dim={dim} unit={unit} />
          <BreakdownTable buckets={buckets} dim={dim} unit={unit} />
        </>
      )}
    </div>
  );
}
