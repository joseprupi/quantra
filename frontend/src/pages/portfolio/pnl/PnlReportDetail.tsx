// One P&L report: header (book, A → B, the two snapshots and runs, status),
// a progress bar while it is queued or running (the report is re-read every
// second), then once done: the KPIs (P&L in the book currency and per trade
// currency, NPV A, NPV B, trades common / new / removed / amended, residual
// and excluded), the explain (waterfall and legs, factors), and tabs:
// Breakdown (sub-book / product / currency / counterparty), Top movers,
// Lines (paged), Residual & excluded, Passes & context. Export CSV, Delete.
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import NotFoundState from '../../../components/entity/NotFoundState';
import { RunStatusChip } from '../../../components/portfolio/RunStatus';
import { SnapshotLinkChip } from '../../../components/portfolio/SnapshotChips';
import BackLink from '../../../components/ui/BackLink';
import Button, { buttonClass } from '../../../components/ui/Button';
import { useConfirmDialog } from '../../../components/ui/ConfirmDialog';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import PageShell from '../../../components/ui/PageShell';
import { unwrapResult } from '../../../lib/api/apiError';
import {
  BREAKDOWN_DIMENSIONS,
  deletePnlReport,
  downloadPnlCsv,
  formatPnl,
  fxMissingCurrencies,
  isReportActive,
  reportFilename,
  reportTitle,
  type BreakdownDimension,
  type PnlReport,
} from '../../../lib/api/pnl';
import { formatDuration } from '../../../lib/api/runs';
import { formatTimestamp } from '../../../lib/time';
import PnlBreakdownTab from './PnlBreakdownTab';
import PnlContextTab from './PnlContextTab';
import PnlExplainCard from './PnlExplainCard';
import PnlLinesTab, { LINE_STATUS_PARAM } from './PnlLinesTab';
import { TopMoversTable, TopRefusedTable } from './PnlTopTables';
import { ReportProgress } from './pnlUi';
import { usePnlPolling } from './usePnlPolling';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';
import { plainRunFailure } from '../../../lib/portfolio/plainReasons';

export type PnlTab = 'breakdown' | 'movers' | 'lines' | 'refused' | 'context';
const TABS: PnlTab[] = ['breakdown', 'movers', 'lines', 'refused', 'context'];

function Kpi({ label, value, sub, testId, wide = false }: { label: string; value: ReactNode; sub?: ReactNode; testId?: string; wide?: boolean }) {
  return (
    <div className={`rounded-lg bg-surface-sunken p-3 ${wide ? 'col-span-2' : ''}`}>
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className={`mt-0.5 break-all font-mono font-semibold text-fg ${wide ? 'text-xl' : 'text-sm'}`} data-testid={testId}>
        {value}
      </dd>
      {sub ? <div className="mt-1 text-[11px] text-fg-muted">{sub}</div> : null}
    </div>
  );
}

function Kpis({ report }: { report: PnlReport }) {
  const ccy = report.reporting_currency ?? '';
  const t = report.totals;
  const c = report.counts;
  const byCcy = Object.entries(t?.by_currency ?? {}).sort((a, b) => Math.abs(b[1].pnl) - Math.abs(a[1].pnl));
  const missing = fxMissingCurrencies(report);
  const pnl = t?.pnl ?? null;
  return (
    <dl className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8" data-testid="pnl-kpis">
      <Kpi
        wide
        label={`Total P&L${ccy ? ` (${ccy})` : ''}`}
        testId="pnl-kpi-total"
        value={pnl === null ? <span className="text-warn">per currency only</span> : <span className={pnl < 0 ? 'text-error' : pnl > 0 ? 'text-ok' : ''}>{`${formatPnl(pnl)} ${ccy}`}</span>}
        sub={
          <div className="space-y-0.5 font-mono" data-testid="pnl-kpi-by-ccy">
            {byCcy.map(([k, v]) => (
              <p key={k}>
                {formatPnl(v.pnl)} {k}
              </p>
            ))}
            {missing.length ? <p className="font-sans text-warn">No FX rate to {ccy} for {missing.join(', ')} in snapshot B</p> : null}
          </div>
        }
      />
      <Kpi label={`NPV A${ccy ? ` (${ccy})` : ''}`} testId="pnl-kpi-npv-a" value={formatPnl(t?.npv_a).replace(/^\+/, '')} sub={report.as_of_a} />
      <Kpi label={`NPV B${ccy ? ` (${ccy})` : ''}`} testId="pnl-kpi-npv-b" value={formatPnl(t?.npv_b).replace(/^\+/, '')} sub={report.as_of_b} />
      <Kpi
        label="Common trades"
        testId="pnl-kpi-common"
        value={(c?.common ?? 0).toLocaleString('en-US')}
        sub={
          <span data-testid="pnl-kpi-cash">
            of {(c?.lines ?? 0).toLocaleString('en-US')} lines
            {report.explain?.cash != null ? ` · ${formatPnl(report.explain.cash)} ${ccy} cash received, in the carry` : ''}
          </span>
        }
      />
      <Kpi
        label="New / removed / amended"
        testId="pnl-kpi-trade-set"
        value={
          <span>
            <span className="text-ok">{(c?.new ?? 0).toLocaleString('en-US')}</span> / <span className="text-error">{(c?.removed ?? 0).toLocaleString('en-US')}</span> /{' '}
            <span className={c?.amended ? 'text-warn' : ''}>{(c?.amended ?? 0).toLocaleString('en-US')}</span>
          </span>
        }
      />
      <Kpi
        label="Residual / excluded"
        testId="pnl-kpi-refused"
        value={
          <span>
            <span className={c?.residual ? 'text-warn' : ''}>{(c?.residual ?? 0).toLocaleString('en-US')}</span> / <span className={c?.excluded ? 'text-error' : ''}>{(c?.excluded ?? 0).toLocaleString('en-US')}</span>
          </span>
        }
        sub={`${(c?.ok ?? 0).toLocaleString('en-US')} explained`}
      />
      <Kpi label="Duration" testId="pnl-kpi-wall" value={formatDuration(report.timing?.wall_ms ?? null)} sub={report.explain_by_factor ? 'explained by market data' : undefined} />
    </dl>
  );
}

export default function PnlReportDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [technical] = useShowTechnicalDetails();
  const tab: PnlTab = (TABS as string[]).includes(params.get('tab') ?? '') ? (params.get('tab') as PnlTab) : 'breakdown';
  const rawDim = params.get('dim') ?? '';
  const dim: BreakdownDimension = (BREAKDOWN_DIMENSIONS as string[]).includes(rawDim) ? (rawDim as BreakdownDimension) : 'by_book';
  const currency = params.get('ccy');
  const { report, notFound, error } = usePnlPolling(id);
  const [actionError, setActionError] = useState<unknown>(null);
  const [busy, setBusy] = useState<'export' | 'delete' | null>(null);
  const { confirm, dialog } = useConfirmDialog();

  const setParam = (changes: Record<string, string | undefined>, resetPage = false) =>
    setParams(prev => {
      const p = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(changes)) {
        if (v) p.set(k, v);
        else p.delete(k);
      }
      if (resetPage) p.delete('page');
      return p;
    });
  const setTab = (next: PnlTab, extra: Record<string, string | undefined> = {}) => setParam({ tab: next === 'breakdown' ? undefined : next, ...extra }, Object.keys(extra).length > 0);

  const act = async (what: 'export' | 'delete', fn: () => Promise<void>) => {
    setBusy(what);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(null);
    }
  };
  const doExport = (r: PnlReport) => act('export', async () => unwrapResult(await downloadPnlCsv(r.id, reportFilename(r))));
  const doDelete = async (r: PnlReport) => {
    const ok = await confirm({
      title: 'Delete this P&L report?',
      message: isReportActive(r.status) ? 'Its revaluations still running are cancelled. Valuations A and B are kept.' : 'Valuations A and B and the revaluations are kept.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    await act('delete', async () => {
      unwrapResult(await deletePnlReport(r.id));
      navigate('/portfolio/pnl');
    });
  };

  if (notFound) {
    return (
      <PageShell title="P&L report">
        <NotFoundState title="This P&L report does not exist" message="It may have been deleted or belong to another user, or the link is wrong." backTo="/portfolio/pnl" backLabel="Back to P&L reports" />
      </PageShell>
    );
  }

  const active = report ? isReportActive(report.status) : false;
  const done = report?.status === 'done';
  const refusedCount = (report?.counts?.residual ?? 0) + (report?.counts?.excluded ?? 0);

  return (
    <PageShell title={report ? `P&L · ${reportTitle(report)}` : 'P&L report'} width="full">
      <BackLink label="P&L reports" to="/portfolio/pnl" className="mb-4 flex items-center gap-1 text-sm text-fg-muted hover:text-fg" />
      {dialog}
      {error && !report ? <ErrorBanner error={error} title="Could not load the report" /> : null}
      {!report ? (
        error ? null : (
          <div className="flex items-center gap-3 p-6 text-sm text-fg-muted" role="status">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent" aria-hidden="true" />
            Loading the report…
          </div>
        )
      ) : (
        <>
          <header className="mb-5 flex flex-wrap items-start justify-between gap-4" data-testid="pnl-header">
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-2xl font-semibold text-fg" data-testid="pnl-title">
                  P&L of{' '}
                  <Link to={`/portfolio/books/${report.book_id}`} className="hover:text-accent hover:underline">
                    {reportTitle(report)}
                  </Link>{' '}
                  <span className="text-fg-muted">
                    {report.as_of_a} → {report.as_of_b}
                  </span>
                </h1>
                <RunStatusChip status={report.status} />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
                <span>A</span>
                <SnapshotLinkChip id={report.snapshot_a_id} name={report.context?.snapshot_a?.name} asOf={report.as_of_a} />
                <Link to={`/portfolio/runs/${report.run_a_id}`} className="text-accent hover:underline" data-testid="pnl-run-a">
                  valuation A
                </Link>
                <span aria-hidden="true">·</span>
                <span>B</span>
                <SnapshotLinkChip id={report.snapshot_b_id} name={report.context?.snapshot_b?.name} asOf={report.as_of_b} />
                <Link to={`/portfolio/runs/${report.run_b_id}`} className="text-accent hover:underline" data-testid="pnl-run-b">
                  valuation B
                </Link>
                {technical && report.roll_run_id ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <Link to={`/portfolio/runs/${report.roll_run_id}`} className="text-accent hover:underline" data-testid="pnl-run-roll">
                      carry revaluation
                    </Link>
                  </>
                ) : null}
                {technical && report.cash_run_id ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <Link to={`/portfolio/runs/${report.cash_run_id}`} className="text-accent hover:underline" data-testid="pnl-run-cash">
                      cash revaluation
                    </Link>
                  </>
                ) : null}
                <span>
                  queued {formatTimestamp(report.created_at)}
                  {report.created_by ? ` by ${report.created_by}` : ''}
                </span>
                {report.explain_by_factor ? <span>explained by market data</span> : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => void doExport(report)} disabled={busy !== null || !done} data-testid="pnl-export">
                {busy === 'export' ? 'Exporting…' : 'Export CSV'}
              </Button>
              <Button variant="danger" onClick={() => void doDelete(report)} disabled={busy !== null} data-testid="pnl-delete">
                {busy === 'delete' ? 'Deleting…' : 'Delete'}
              </Button>
              <Link to="/portfolio/runs" className={buttonClass('ghost')}>
                Runs
              </Link>
            </div>
          </header>

          {actionError ? <ErrorBanner error={actionError} title="The action failed" /> : null}
          {report.error ? (
            <div className="mb-4 rounded-lg border border-error-line bg-error-tint px-4 py-3 text-sm" role="alert" data-testid="pnl-error">
              <p className="font-medium text-error">The report did not finish.</p>
              <p className="mt-1 text-fg">{plainRunFailure(report.error.code)}</p>
              {technical ? (
                <p className="mt-1 font-mono text-xs text-fg-muted" data-testid="pnl-error-code">
                  {report.error.code ?? 'pnl_report_failed'}: {report.error.message ?? ''}
                </p>
              ) : null}
            </div>
          ) : null}

          {active ? (
            <section className="mb-5 rounded-xl border border-line bg-surface-raised p-5" aria-label="Report progress" data-testid="pnl-running">
              <ReportProgress report={report} />
              <p className="mt-3 text-xs text-fg-muted">
                The report waits for valuations A and B, then revalues the book for the carry {report.explain_by_factor ? 'and once per market change ' : ''}and computes the lines. The page follows it.
              </p>
            </section>
          ) : null}

          {done ? (
            <>
              {report.fx_missing ? (
                <p className="mb-4 rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-warn" data-testid="pnl-fx-missing">
                  Snapshot B has no FX rate to {report.reporting_currency} for {fxMissingCurrencies(report).join(', ') || 'some trade currencies'}: the totals, explain and
                  waterfall are per trade currency; the book-currency figures are left out rather than mixed.
                </p>
              ) : null}
              <section className="mb-5 rounded-xl border border-line bg-surface-raised p-5" aria-label="Report figures">
                <Kpis report={report} />
              </section>
              <div className="mb-5">
                <PnlExplainCard report={report} currency={currency} onCurrency={c => setParam({ ccy: c })} />
              </div>

              <div className="mb-4 flex gap-1 overflow-x-auto border-b border-line" role="tablist" aria-label="Report views">
                {TABS.map(t => {
                  const label =
                    t === 'breakdown'
                      ? 'Breakdown'
                      : t === 'movers'
                        ? 'Top movers'
                        : t === 'lines'
                          ? `Lines (${(report.counts?.lines ?? 0).toLocaleString('en-US')})`
                          : t === 'refused'
                            ? `Residual & excluded${refusedCount ? ` (${refusedCount.toLocaleString('en-US')})` : ''}`
                            : 'Passes & context';
                  return (
                    <button
                      key={t}
                      type="button"
                      role="tab"
                      aria-selected={tab === t}
                      onClick={() => setTab(t)}
                      className={`-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium ${tab === t ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg'}`}
                      data-testid={`pnl-tab-${t}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              {tab === 'breakdown' ? (
                <PnlBreakdownTab report={report} dim={dim} onDim={d => setParam({ dim: d === 'by_book' ? undefined : d })} />
              ) : tab === 'movers' ? (
                <TopMoversTable report={report} />
              ) : tab === 'lines' ? (
                <PnlLinesTab report={report} />
              ) : tab === 'refused' ? (
                <TopRefusedTable report={report} onShowAll={s => setTab('lines', { [LINE_STATUS_PARAM]: s, sort: '-npv_a' })} />
              ) : (
                <PnlContextTab report={report} />
              )}
            </>
          ) : (
            <PnlContextTab report={report} />
          )}
        </>
      )}
    </PageShell>
  );
}
