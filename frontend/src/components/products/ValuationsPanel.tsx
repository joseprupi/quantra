// The NPV of one trade on every date it was valued: a chart over as_of, the
// rows (Price on the trade page and the runs of the books that hold it), a
// compare of two rows and a CSV export. Reads GET /v1/{product}/{id}/valuations.
import { Fragment, memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Plot from 'react-plotly.js';
import Button from '../ui/Button';
import { PLOT_CONFIG } from '../../pages/market-data/vol-workbench/plotRevision';
import { ACCENT, ACCENT_LIGHT, axis, baseLayout } from '../../pages/market-data/commodities/chartStyle';
import { formatAmount, resultStatusLabel } from '../../lib/api/runs';
import {
  MAX_VALUATIONS,
  chartRows,
  compareValuations,
  downloadText,
  listTradeValuations,
  sourceLabel,
  valuationsCsv,
  type TradeValuation,
  type TradeValuationPage,
  type ValuationSource,
} from '../../lib/api/valuations';
import { formatLocalTime } from '../../lib/time';

export interface ValuationsPanelProps {
  /** Product API path, e.g. `/v1/swaps/ir`. */
  entityPath: string;
  /** Server id of the saved trade (the record row; the API resolves its priced row). */
  entityId: string;
  /** Change to refetch (e.g. after a Price on the page). */
  refreshKey?: unknown;
  /** File name stem of the CSV export. */
  fileStem?: string;
}

const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';
const INPUT = 'rounded-lg border border-line-strong bg-surface-sunken px-2 py-1 text-sm text-fg focus:border-accent focus:outline-none';

const STATUS_CLASS: Record<string, string> = {
  priced: 'border-ok-line bg-ok-tint text-ok',
  refused: 'border-warn-line bg-warn-tint text-warn',
  failed: 'border-error-line bg-error-tint text-error',
  timed_out: 'border-warn-line bg-warn-tint text-warn',
};

function signed(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${formatAmount(v)}`;
}

function changeClass(v: number | null | undefined): string {
  if (v === null || v === undefined || v === 0) return 'text-fg-muted';
  return v > 0 ? 'text-ok' : 'text-error';
}

const ValuationsChart = memo(function ValuationsChart({ rows, currency }: { rows: TradeValuation[]; currency: string }) {
  const points = useMemo(() => chartRows(rows), [rows]);
  const data = useMemo(
    () => [
      {
        type: 'scatter',
        mode: 'lines+markers',
        name: 'NPV',
        x: points.map(p => p.as_of),
        y: points.map(p => p.npv),
        line: { color: ACCENT, width: 1.5 },
        marker: {
          size: 9,
          color: ACCENT_LIGHT,
          // Runs: filled points; Price on the page: hollow.
          symbol: points.map(p => (p.source === 'run' ? 'circle' : 'circle-open')),
          line: { color: ACCENT_LIGHT, width: 2 },
        },
        customdata: points.map(p => [sourceLabel(p), p.snapshot_name || (p.market_snapshot_id ? p.market_snapshot_id.slice(0, 8) : 'live market'), p.currency ?? '']),
        hovertemplate: '%{x|%Y-%m-%d}<br>NPV %{y:,.2f} %{customdata[2]}<br>%{customdata[0]}<br>Snapshot: %{customdata[1]}<extra></extra>',
      },
    ],
    [points],
  );
  const layout = useMemo(
    () =>
      baseLayout(260, {
        uirevision: 'valuations',
        showlegend: false,
        // Room above the last point for the chart's tool bar.
        margin: { l: 64, r: 16, t: 32, b: 44 },
        xaxis: axis('As of', { type: 'date', tickformat: '%Y-%m-%d' }),
        yaxis: axis(`NPV${currency ? ` (${currency})` : ''}`, { tickformat: '~s' }),
      }),
    [currency],
  );
  if (points.length === 0) return <p className="text-xs text-fg-muted">No priced valuation to chart in this range.</p>;
  return (
    <div data-testid="valuations-chart" data-points={points.length}>
      <Plot data={data as never} layout={layout as never} config={PLOT_CONFIG} style={{ width: '100%' }} useResizeHandler />
      <p className="mt-1 text-[11px] text-fg-muted">
        <span aria-hidden="true">●</span> run of a book · <span aria-hidden="true">○</span> Price on this page
      </p>
    </div>
  );
});

function CompareTable({ a, b, onClose }: { a: TradeValuation; b: TradeValuation; onClose: () => void }) {
  const rows = useMemo(() => compareValuations(a, b), [a, b]);
  // Rates and spreads (|x| < 1) read to 6 decimals, amounts to 2; a change uses its row's precision.
  const digits = (r: { a: number | string | null; b: number | string | null }) =>
    [r.a, r.b].some(v => typeof v === 'number' && v !== 0 && Math.abs(v) < 1) ? 6 : 2;
  const show = (v: number | string | null, d: number) => (v === null ? '—' : typeof v === 'number' ? formatAmount(v, d) : v);
  const showDelta = (v: number | null, d: number) => (v === null ? '—' : `${v > 0 ? '+' : ''}${formatAmount(v, d)}`);
  return (
    <div className="mt-4 rounded-lg border border-line bg-surface-sunken p-3" data-testid="valuations-compare">
      <div className="mb-2 flex items-center justify-between">
        <h4 className="text-sm font-semibold text-fg">
          Compare {a.as_of} ({sourceLabel(a)}) with {b.as_of} ({sourceLabel(b)})
        </h4>
        <Button onClick={onClose}>Close</Button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line">
              <th scope="col" className={`${TH} text-left`}>Measure</th>
              <th scope="col" className={`${TH} text-right`}>{a.as_of}</th>
              <th scope="col" className={`${TH} text-right`}>{b.as_of}</th>
              <th scope="col" className={`${TH} text-right`}>Change</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.key} className="border-b border-line-subtle last:border-0" data-testid="compare-row">
                <td className="px-3 py-1.5 font-mono text-xs text-fg-secondary">{r.key}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-fg">{show(r.a, digits(r))}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-fg">{show(r.b, digits(r))}</td>
                <td className={`px-3 py-1.5 text-right tabular-nums ${changeClass(r.delta)}`}>{showDelta(r.delta, digits(r))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MeasuresList({ row }: { row: TradeValuation }) {
  if (row.error) {
    return (
      <div className="text-xs">
        <span className="font-mono text-warn">{row.error.code}</span>
        <span className="ml-2 text-fg-secondary">{row.error.message}</span>
      </div>
    );
  }
  const entries = Object.entries(row.measures ?? {});
  if (entries.length === 0) return <p className="text-xs text-fg-muted">The result carries no other measure.</p>;
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-fg-secondary" data-testid="valuation-measures">
      {JSON.stringify(row.measures, null, 2)}
    </pre>
  );
}

/**
 * The Valuations tab of a trade page. Empty until the trade is priced by
 * reference (Price on the saved, unedited trade) or valued in a book run.
 */
export default function ValuationsPanel({ entityPath, entityId, refreshKey, fileStem = 'valuations' }: ValuationsPanelProps) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [source, setSource] = useState<ValuationSource | 'all'>('all');
  const [latest, setLatest] = useState(false);
  const [page, setPage] = useState<TradeValuationPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<string[]>([]);
  const [comparing, setComparing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await listTradeValuations(entityPath, entityId, {
      from: from || undefined,
      to: to || undefined,
      source,
      latest,
      limit: MAX_VALUATIONS,
      offset: 0,
    });
    setLoading(false);
    if (res.ok) {
      setPage(res.data);
      setError(null);
    } else {
      setError(res.envelope.error || 'The valuations could not be read.');
    }
  }, [entityPath, entityId, from, to, source, latest]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const rows = useMemo(() => page?.items ?? [], [page]);
  const summary = page?.summary;
  const currency = summary?.last_currency ?? rows.find(r => r.currency)?.currency ?? '';
  const selected = picked.map(id => rows.find(r => r.history_id === id)).filter((r): r is TradeValuation => Boolean(r));
  const filtered = Boolean(from || to || source !== 'all' || latest);

  const toggle = (id: string) => setOpen(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const pick = (id: string) => {
    setComparing(false);
    setPicked(prev => (prev.includes(id) ? prev.filter(p => p !== id) : [...prev, id].slice(-2)));
  };
  // Older first in the compare (A = earlier as_of).
  const pair = selected.length === 2 ? [...selected].sort((x, y) => ((x.as_of ?? '') < (y.as_of ?? '') ? -1 : 1)) : null;

  return (
    <section className="rounded-xl border border-line bg-surface-raised p-4" data-testid="valuations-panel">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-fg">Valuations</h3>
          <p className="text-xs text-fg-muted">The NPV of this trade on every date it was priced: Price on this page and the runs of the books that hold it.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2 text-xs text-fg-muted">
          <label className="flex flex-col gap-0.5">
            From
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} className={INPUT} data-testid="valuations-from" />
          </label>
          <label className="flex flex-col gap-0.5">
            To
            <input type="date" value={to} onChange={e => setTo(e.target.value)} className={INPUT} data-testid="valuations-to" />
          </label>
          <label className="flex flex-col gap-0.5">
            Source
            <select value={source} onChange={e => setSource(e.target.value as ValuationSource | 'all')} className={INPUT} data-testid="valuations-source">
              <option value="all">All</option>
              <option value="manual">Price on this page</option>
              <option value="run">Runs</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5 pb-1.5" title="Keep the last Price of each day (every run is kept)">
            <input type="checkbox" checked={latest} onChange={e => setLatest(e.target.checked)} data-testid="valuations-latest" />
            Last price of each day
          </label>
          <Button onClick={() => void load()} disabled={loading} data-testid="valuations-refresh">
            {loading ? 'Loading…' : 'Refresh'}
          </Button>
          <Button onClick={() => downloadText(`${fileStem}.csv`, valuationsCsv(rows))} disabled={rows.length === 0} data-testid="valuations-csv">
            Download CSV
          </Button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="mb-3 rounded-lg border border-error-line bg-error-tint px-3 py-2 text-sm text-error" data-testid="valuations-error">
          {error}
        </p>
      ) : null}

      {page && rows.length === 0 && !error ? (
        <div className="rounded-lg border border-dashed border-line px-4 py-6 text-sm text-fg-secondary" data-testid="valuations-empty">
          {filtered ? (
            <p>No valuation matches these filters.</p>
          ) : (
            <>
              <p className="font-medium text-fg">No valuation yet.</p>
              <p className="mt-1">
                A valuation is recorded each time this trade is priced as saved: click Price on this page (with no unsaved edits), or value a book that holds it from{' '}
                <Link to="/portfolio/runs" className="text-accent hover:underline">Portfolio → Runs</Link>. Pricing an edited, unsaved trade is not recorded here.
              </p>
            </>
          )}
        </div>
      ) : null}

      {rows.length > 0 && summary ? (
        <>
          <dl className="mb-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4" data-testid="valuations-summary">
            <div>
              <dt className="text-xs text-fg-muted">Last NPV{summary.last_npv_as_of ? ` (${summary.last_npv_as_of})` : ''}</dt>
              <dd className="tabular-nums text-fg" data-testid="valuations-last-npv">
                {formatAmount(summary.last_npv)} {summary.last_currency ?? ''}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-fg-muted">Change vs {summary.previous_as_of ?? 'previous date'}</dt>
              <dd className={`tabular-nums ${changeClass(summary.change)}`}>{signed(summary.change)}</dd>
            </div>
            <div>
              <dt className="text-xs text-fg-muted">Valuations</dt>
              <dd className="tabular-nums text-fg" data-testid="valuations-count">
                {summary.count.toLocaleString('en-US')}
                {summary.refused || summary.failed ? <span className="ml-1 text-xs text-warn">({(summary.refused ?? 0) + (summary.failed ?? 0)} not priced)</span> : null}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-fg-muted">Dates</dt>
              <dd className="tabular-nums text-fg">
                {summary.first_as_of ?? '—'} → {summary.last_as_of ?? '—'}
              </dd>
            </div>
          </dl>

          <ValuationsChart rows={rows} currency={currency} />

          {page?.page.has_more ? (
            <p className="mt-2 text-xs text-warn">Showing the {rows.length.toLocaleString('en-US')} most recent of {page.page.total.toLocaleString('en-US')}; narrow the dates to see older ones.</p>
          ) : null}

          <div className="mt-3 flex items-center gap-2 text-xs text-fg-muted">
            <span>{picked.length === 2 ? 'Two rows ticked.' : 'Tick two rows to compare their measures.'}</span>
            <Button onClick={() => setComparing(true)} disabled={!pair} data-testid="valuations-compare-button">
              Compare
            </Button>
          </div>
          {comparing && pair ? <CompareTable a={pair[0]} b={pair[1]} onClose={() => setComparing(false)} /> : null}

          <div className="mt-3 overflow-x-auto rounded-lg border border-line">
            <table className="w-full text-sm" data-testid="valuations-table">
              <thead>
                <tr className="border-b border-line bg-surface-sunken">
                  <th scope="col" className={`${TH} w-8`}><span className="sr-only">Compare</span></th>
                  <th scope="col" className={`${TH} text-left`}>As of</th>
                  <th scope="col" className={`${TH} text-right`}>NPV</th>
                  <th scope="col" className={`${TH} text-left`}>Ccy</th>
                  <th scope="col" className={`${TH} text-right`}>Change</th>
                  <th scope="col" className={`${TH} text-left`}>Source</th>
                  <th scope="col" className={`${TH} text-left`}>Snapshot</th>
                  <th scope="col" className={`${TH} text-left`}>Status</th>
                  <th scope="col" className={`${TH} text-right`}>Version</th>
                  <th scope="col" className={`${TH} text-left`}>Priced at</th>
                  <th scope="col" className={TH}><span className="sr-only">Details</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => {
                  const expanded = open.has(r.history_id);
                  return (
                    <Fragment key={r.history_id}>
                      <tr className="border-b border-line-subtle last:border-0" data-testid="valuation-row" data-source={r.source} data-as-of={r.as_of ?? ''}>
                        <td className="px-3 py-2">
                          <input
                            type="checkbox"
                            checked={picked.includes(r.history_id)}
                            onChange={() => pick(r.history_id)}
                            aria-label={`Compare the valuation of ${r.as_of}`}
                            data-testid="valuation-pick"
                          />
                        </td>
                        <td className="px-3 py-2 tabular-nums text-fg">{r.as_of ?? '—'}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-fg" data-testid="valuation-npv">{formatAmount(r.npv)}</td>
                        <td className="px-3 py-2 text-fg-secondary">{r.currency ?? ''}</td>
                        <td className={`px-3 py-2 text-right tabular-nums ${changeClass(r.change)}`} title={r.previous_as_of ? `vs ${r.previous_as_of}` : undefined}>
                          {signed(r.change)}
                        </td>
                        <td className="px-3 py-2">
                          {r.source === 'run' && r.run_id ? (
                            <Link to={`/portfolio/runs/${r.run_id}`} className="text-accent hover:underline" data-testid="valuation-run-link">
                              {sourceLabel(r)}
                            </Link>
                          ) : (
                            <span className="text-fg-secondary">{sourceLabel(r)}</span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          {r.market_snapshot_id ? (
                            <Link to={`/market-data/snapshots/${r.market_snapshot_id}`} className="text-accent hover:underline" data-testid="valuation-snapshot-link">
                              {r.snapshot_name || r.market_snapshot_id.slice(0, 8)}
                            </Link>
                          ) : (
                            <span className="text-fg-muted">live market</span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <span className={`inline-flex rounded border px-1.5 py-0.5 text-[11px] font-medium ${STATUS_CLASS[r.status] ?? ''}`} data-testid="valuation-status">
                            {resultStatusLabel(r.status)}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">{r.trade_version ? `v${r.trade_version}` : '—'}</td>
                        <td className="px-3 py-2 text-xs text-fg-muted" title={r.priced_at}>
                          {r.priced_at.slice(0, 10)} {formatLocalTime(new Date(r.priced_at))}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right text-xs">
                          <button type="button" onClick={() => toggle(r.history_id)} className="text-accent hover:underline" aria-expanded={expanded} data-testid="valuation-expand">
                            {expanded ? 'Hide' : r.error ? 'Error' : 'Measures'}
                          </button>
                          {r.request_id ? (
                            <Link to={`/investigate?request_id=${encodeURIComponent(r.request_id)}`} className="ml-3 text-accent hover:underline" data-testid="valuation-investigate">
                              Investigate
                            </Link>
                          ) : null}
                        </td>
                      </tr>
                      {expanded ? (
                        <tr className="border-b border-line-subtle bg-surface-sunken">
                          <td />
                          <td colSpan={10} className="px-3 py-2">
                            <MeasuresList row={r} />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </section>
  );
}
