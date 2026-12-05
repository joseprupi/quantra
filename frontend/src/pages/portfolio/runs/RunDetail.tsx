// One valuation run: header (book, snapshot, status, who / when), a progress
// bar that moves while the run is queued or running (the run is re-read every
// second), the figures a desk user acts on (total NPV in the book currency and
// by trade currency, trades valued of the total and how many were not, the
// duration), and the tabs Results (paged table), Summary (by product /
// sub-book / currency) and Not valued (the reasons in plain words). With
// "Show technical details" on, a last tab Diagnostics shows how the run was
// executed. Actions: Cancel, Rerun not valued, Export CSV.
import SnapshotWarnings from './SnapshotWarnings';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import NotFoundState from '../../../components/entity/NotFoundState';
import { SnapshotLinkChip } from '../../../components/portfolio/SnapshotChips';
import { RunProgressBar, RunStatusChip } from '../../../components/portfolio/RunStatus';
import BackLink from '../../../components/ui/BackLink';
import Button, { buttonClass } from '../../../components/ui/Button';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import Notice from '../../../components/ui/Notice';
import PageShell from '../../../components/ui/PageShell';
import { unwrapResult } from '../../../lib/api/apiError';
import {
  cancelRun,
  downloadRunCsv,
  formatAmount,
  formatDuration,
  getRunSummary,
  isActive,
  listRuns,
  npvByCurrencyLines,
  progressUnit,
  rerunFailed,
  runKind,
  unpricedCount,
  wallMs,
  type ErrorBucket,
  type RunResponse,
  type RunSummary,
} from '../../../lib/api/runs';
import { createPnlReport, listPnlReports, previousRun } from '../../../lib/api/pnl';
import { formatTimestamp } from '../../../lib/time';
import RunErrorsTab from './RunErrorsTab';
import RunResultsTab, { RESULT_PRODUCT_PARAM, RESULT_STATUS_PARAM } from './RunResultsTab';
import RunSummaryTab from './RunSummaryTab';
import { runTitle } from './RunsPage';
import { useRunPolling, type RunPolling } from './useRunPolling';
import RunDiagnosticsTab from './RunDiagnosticsTab';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';
import { plainRunFailure } from '../../../lib/portfolio/plainReasons';
import SensitivityRunDetail from './sensitivity/SensitivityRunDetail';

export type RunTab = 'results' | 'summary' | 'errors' | 'diagnostics';
const DESK_TABS: RunTab[] = ['results', 'summary', 'errors'];
/** The tabs shown: Diagnostics last, only with "Show technical details". */
export function runTabs(technical: boolean): RunTab[] {
  return technical ? [...DESK_TABS, 'diagnostics'] : DESK_TABS;
}
/** While a run runs, its totals are re-read this often (the run itself every second). */
export const SUMMARY_POLL_MS = 5000;
/** While a run runs, the results page is re-read at most this often (when new results came in). */
export const RESULTS_REFRESH_MS = 3000;

function Kpi({ label, value, sub, testId }: { label: string; value: ReactNode; sub?: ReactNode; testId?: string }) {
  return (
    <div className="rounded-lg bg-surface-sunken p-3">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="mt-0.5 break-all font-mono text-sm font-semibold text-fg" data-testid={testId}>
        {value}
      </dd>
      {sub ? <p className="mt-0.5 text-[11px] text-fg-muted">{sub}</p> : null}
    </div>
  );
}

/** The run page: a sensitivity run has its own page; every other kind this one. */
export default function RunDetail() {
  const { id } = useParams();
  const polling = useRunPolling(id);
  if (polling.run && runKind(polling.run) === 'sensitivity') return <SensitivityRunDetail id={id!} polling={polling} />;
  return <ValuationRunDetail id={id} polling={polling} />;
}

/** "Valuation of", "P&L revaluation of", "Maintenance of". */
export function runHeading(kind: string): string {
  if (kind === 'pnl_roll') return 'P&L revaluation of';
  if (kind === 'block_build') return 'Maintenance of';
  if (kind === 'sensitivity') return 'Sensitivities of';
  return 'Valuation of';
}

function ValuationRunDetail({ id, polling }: { id: string | undefined; polling: RunPolling }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [technical] = useShowTechnicalDetails();
  const TABS = runTabs(technical);
  const tab: RunTab = (TABS as string[]).includes(params.get('tab') ?? '') ? (params.get('tab') as RunTab) : 'results';
  const { run, notFound, error, refresh, setRun } = polling;
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const [summaryError, setSummaryError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<'cancel' | 'rerun' | 'export' | 'pnl' | null>(null);

  const status = run?.status;
  const active = isActive(status);

  // Totals: once when the run is read, every few seconds while it runs, once more when it ends.
  const summaryAt = useRef(0);
  const loadSummary = useCallback(async () => {
    if (!id) return;
    summaryAt.current = Date.now();
    const res = await getRunSummary(id, { quiet: true });
    if (res.ok) {
      setSummary(res.data);
      setSummaryError(null);
    } else {
      setSummaryError(res);
    }
  }, [id]);
  useEffect(() => {
    if (!run) return;
    if (!active || Date.now() - summaryAt.current >= SUMMARY_POLL_MS) void loadSummary();
    // Re-read on each poll of the run, throttled above.
  }, [run?.progress.done, status, loadSummary]);

  // Results page: re-read when new results came in, at most every few seconds, and once at the end.
  const [resultsKey, setResultsKey] = useState('0');
  const resultsAt = useRef(0);
  const done = run?.progress.done ?? 0;
  useEffect(() => {
    if (!run) return;
    if (!active) {
      setResultsKey(`final:${status}:${done}`);
      return;
    }
    if (Date.now() - resultsAt.current >= RESULTS_REFRESH_MS) {
      resultsAt.current = Date.now();
      setResultsKey(`live:${done}`);
    }
    // Keyed on the count of results, not on the run object (a new one every poll).
  }, [done, active, status]);

  const setTab = (next: RunTab, extra: Record<string, string | undefined> = {}) =>
    setParams(prev => {
      const p = new URLSearchParams(prev);
      if (next === 'results') p.delete('tab');
      else p.set('tab', next);
      for (const [k, v] of Object.entries(extra)) {
        if (v) p.set(k, v);
        else p.delete(k);
      }
      if (Object.keys(extra).length) p.delete('page');
      return p;
    });

  const act = async (what: 'cancel' | 'rerun' | 'export' | 'pnl', fn: () => Promise<void>) => {
    setBusy(what);
    setActionError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(null);
    }
  };

  const doCancel = () =>
    act('cancel', async () => {
      setRun(unwrapResult(await cancelRun(id!)));
      setNotice('Cancel requested: the valuation stops shortly; the results so far are kept.');
      refresh();
    });
  const doRerun = () =>
    act('rerun', async () => {
      const next = unwrapResult(await rerunFailed(id!));
      navigate(`/portfolio/runs/${encodeURIComponent(next.id)}`);
    });
  const doExport = (r: RunResponse) =>
    act('export', async () => {
      unwrapResult(await downloadRunCsv(r.id, `${runTitle(r).replace(/[^A-Za-z0-9]+/g, '-')}-${r.as_of}-${r.id.slice(0, 8)}.csv`));
    });

  // A report between the book's previous finished run and this one (an existing one is reopened).
  const doPnlPrevious = (r: RunResponse) =>
    act('pnl', async () => {
      const page = unwrapResult(await listRuns({ bookId: r.book_id, status: 'done', dateTo: r.as_of, limit: 100, offset: 0 }));
      const prev = previousRun(r, page.items ?? []);
      if (!prev) {
        setNotice('No earlier finished run of this book: value it on an older snapshot first, or compare two snapshots from Portfolio → P&L.');
        return;
      }
      const existing = unwrapResult(await listPnlReports({ runId: r.id, limit: 50, offset: 0 })).items ?? [];
      const same = existing.find(x => x.run_a_id === prev.id && x.run_b_id === r.id && x.status !== 'failed');
      const report = same ?? unwrapResult(await createPnlReport({ book_id: r.book_id, run_a_id: prev.id, run_b_id: r.id }));
      navigate(`/portfolio/pnl/${encodeURIComponent(report.id)}`);
    });

  const showErrors = (b: ErrorBucket) => setTab('results', { [RESULT_STATUS_PARAM]: b.status, q: b.code, [RESULT_PRODUCT_PARAM]: undefined });

  if (notFound) {
    return (
      <PageShell title="Run">
        <NotFoundState title="This run does not exist" message="It may belong to another user, or the link is wrong." backTo="/portfolio/runs" backLabel="Back to runs" />
      </PageShell>
    );
  }

  const unpriced = run ? unpricedCount(run.progress) : 0;
  const reporting = summary?.reporting_currency ?? (run?.manifest?.book as { currency?: string } | undefined)?.currency ?? null;
  const ccyLines = npvByCurrencyLines(summary?.npv_by_currency);
  const maintenance = run ? runKind(run) === 'block_build' : false;

  return (
    <PageShell title={run ? `Run · ${runTitle(run)}` : 'Run'} width="full">
      <BackLink label="Runs" to="/portfolio/runs" className="mb-4 flex items-center gap-1 text-sm text-fg-muted hover:text-fg" />
      {error && !run ? <ErrorBanner error={error} title="Could not load the run" /> : null}
      {!run ? (
        error ? null : (
          <div className="flex items-center gap-3 p-6 text-sm text-fg-muted" role="status">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent" aria-hidden="true" />
            Loading the run…
          </div>
        )
      ) : (
        <>
          <header className="mb-5 flex flex-wrap items-start justify-between gap-4" data-testid="run-header">
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-2xl font-semibold text-fg" data-testid="run-title">
                  {runHeading(runKind(run))}{' '}
                  <Link to={`/portfolio/books/${run.book_id}`} className="hover:text-accent hover:underline">
                    {runTitle(run)}
                  </Link>
                </h1>
                <RunStatusChip status={run.status} cancelRequested={run.cancel_requested} />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
                {run.market_snapshot_id ? <SnapshotLinkChip id={run.market_snapshot_id} name={run.market_snapshot_name} asOf={run.as_of} /> : null}
                {run.as_of ? <span>as of {run.as_of}</span> : null}
                <span>
                  queued {formatTimestamp(run.created_at)}
                  {run.created_by ? ` by ${run.created_by}` : ''}
                </span>
                {technical && run.engine_version ? <span>engine {run.engine_version}</span> : null}
                {technical && run.platform_version ? <span>platform {run.platform_version}</span> : null}
                {run.kind === 'pnl_roll' && run.pnl_report_id ? (
                  <Link to={`/portfolio/pnl/${run.pnl_report_id}`} className="text-accent hover:underline" data-testid="run-pnl-report">
                    part of a P&L report
                  </Link>
                ) : null}
                {run.source_run_id ? (
                  <Link to={`/portfolio/runs/${run.source_run_id}`} className="text-accent hover:underline" data-testid="run-source">
                    rerun of the trades not valued earlier
                  </Link>
                ) : null}
                {technical ? <span className="font-mono">run {run.id.slice(0, 8)}</span> : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {active ? (
                <Button variant="danger" onClick={() => void doCancel()} disabled={busy !== null || run.cancel_requested} data-testid="run-cancel">
                  {run.cancel_requested ? 'Cancelling…' : busy === 'cancel' ? 'Cancelling…' : 'Cancel run'}
                </Button>
              ) : null}
              {!active && unpriced > 0 && !maintenance ? (
                <Button onClick={() => void doRerun()} disabled={busy !== null} data-testid="run-rerun">
                  {busy === 'rerun' ? 'Queuing…' : `Rerun ${unpriced.toLocaleString('en-US')} not valued`}
                </Button>
              ) : null}
              {run.status === 'done' && (run.kind ?? 'valuation') === 'valuation' ? (
                <Button onClick={() => void doPnlPrevious(run)} disabled={busy !== null} data-testid="run-pnl-previous" title="P&L report from the book's previous finished run to this one">
                  {busy === 'pnl' ? 'Opening…' : 'P&L vs previous run'}
                </Button>
              ) : null}
              {!maintenance ? (
                <Button onClick={() => void doExport(run)} disabled={busy !== null || run.progress.done === 0} data-testid="run-export">
                  {busy === 'export' ? 'Exporting…' : 'Export CSV'}
                </Button>
              ) : null}
              <Link to="/portfolio/books" className={buttonClass('ghost')}>
                Books
              </Link>
            </div>
          </header>

          {actionError ? <ErrorBanner error={actionError} title="The action failed" /> : null}
          {notice ? (
            <Notice tone="info" onDismiss={() => setNotice(null)}>
              {notice}
            </Notice>
          ) : null}
          {run.error ? (
            <div className="mb-4 rounded-lg border border-error-line bg-error-tint px-4 py-3 text-sm" role="alert" data-testid="run-error">
              <p className="font-medium text-error">The valuation did not finish.</p>
              <p className="mt-1 text-fg">{plainRunFailure(run.error.code)}</p>
              {technical ? (
                <p className="mt-1 font-mono text-xs text-fg-muted" data-testid="run-error-code">
                  {run.error.code ?? 'run_failed'}: {run.error.message ?? ''}
                </p>
              ) : null}
            </div>
          ) : null}

          <SnapshotWarnings warnings={run.snapshot_warnings} technical={technical} />
          <section className="mb-5 rounded-xl border border-line bg-surface-raised p-5" aria-label="Run figures" data-testid="run-kpis">
            <div className="mb-4">
              <RunProgressBar progress={run.progress} status={run.status} unit={progressUnit(run)[1]} />
            </div>
            <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <div className="col-span-2 rounded-lg bg-surface-sunken p-3">
                <dt className="text-xs text-fg-muted">
                  Total NPV{reporting ? ` (${reporting})` : ''}
                  {active ? ' so far' : ''}
                </dt>
                <dd className="mt-0.5 break-all font-mono text-xl font-semibold text-fg" data-testid="run-npv-total">
                  {summary?.npv_reporting == null ? '—' : `${formatAmount(summary.npv_reporting)} ${reporting ?? ''}`}
                </dd>
                <div className="mt-1 space-y-0.5 font-mono text-[11px] text-fg-muted" data-testid="run-npv-by-ccy">
                  {ccyLines.map(l => (
                    <p key={l.currency}>
                      {formatAmount(l.value)} {l.currency}
                    </p>
                  ))}
                  {summary?.fx_missing ? <p className="font-sans text-warn">{summary.fx_missing.toLocaleString('en-US')} without an FX rate to {reporting}</p> : null}
                </div>
              </div>
              <Kpi
                label="Trades valued"
                testId="run-kpi-counts"
                value={
                  <span>
                    <span className="text-ok">{run.progress.priced.toLocaleString('en-US')}</span> of {run.progress.total.toLocaleString('en-US')}
                  </span>
                }
                sub={<NotValuedLine progress={run.progress} onShow={unpriced ? () => setTab('errors') : undefined} />}
              />
              <Kpi label="Duration" testId="run-kpi-wall" value={formatDuration(wallMs(run))} sub={active ? 'so far' : undefined} />
            </dl>
            {summaryError ? <p className="mt-2 text-xs text-warn">The totals could not be read; they refresh with the run.</p> : null}
          </section>

          {maintenance ? (
            technical ? (
              <RunDiagnosticsTab run={run} />
            ) : (
              <p className="rounded-lg border border-line bg-surface-raised px-4 py-3 text-sm text-fg-secondary" data-testid="run-maintenance-note">
                A maintenance run: it prepares the book for faster valuations and prices nothing.
              </p>
            )
          ) : (
            <>
              <div className="mb-4 flex gap-1 border-b border-line" role="tablist" aria-label="Run views">
                {TABS.map(t => {
                  const label =
                    t === 'results' ? 'Results' : t === 'summary' ? 'Summary' : t === 'diagnostics' ? 'Diagnostics' : `Not valued${unpriced ? ` (${unpriced.toLocaleString('en-US')})` : ''}`;
                  return (
                    <button
                      key={t}
                      type="button"
                      role="tab"
                      aria-selected={tab === t}
                      onClick={() => setTab(t)}
                      className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg'}`}
                      data-testid={`run-tab-${t}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              {tab === 'results' ? (
                <RunResultsTab runId={run.id} reloadKey={resultsKey} reportingCurrency={reporting} />
              ) : tab === 'summary' ? (
                <RunSummaryTab summary={summary} />
              ) : tab === 'diagnostics' ? (
                <RunDiagnosticsTab run={run} />
              ) : (
                <RunErrorsTab summary={summary} onShow={showErrors} onRerun={() => void doRerun()} rerunDisabled={active} rerunBusy={busy === 'rerun'} />
              )}
            </>
          )}
        </>
      )}
    </PageShell>
  );
}

/** "12 not valued: 10 missing or invalid input · 2 timed out", or "all valued". */
export function NotValuedLine({ progress, onShow }: { progress: { refused: number; failed: number; timed_out?: number | null; done: number; total: number }; onShow?: () => void }) {
  const refused = progress.refused;
  const failed = progress.failed;
  const timedOut = progress.timed_out ?? 0;
  const total = refused + failed + timedOut;
  if (!total) return <span data-testid="run-kpi-not-valued">{progress.done >= progress.total && progress.total ? 'every trade valued' : 'none not valued so far'}</span>;
  const parts = [
    refused ? `${refused.toLocaleString('en-US')} missing or invalid input` : null,
    failed ? `${failed.toLocaleString('en-US')} service error` : null,
    timedOut ? `${timedOut.toLocaleString('en-US')} took too long` : null,
  ].filter(Boolean);
  const text = `${total.toLocaleString('en-US')} not valued: ${parts.join(' · ')}`;
  return onShow ? (
    <button type="button" className="text-left text-warn hover:underline" onClick={onShow} data-testid="run-kpi-not-valued">
      {text}
    </button>
  ) : (
    <span className="text-warn" data-testid="run-kpi-not-valued">
      {text}
    </span>
  );
}
