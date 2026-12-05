// One sensitivity run: header (book, snapshot, what was bumped and by how
// much, status, who / when), a progress bar while it runs (the run is re-read
// every second, the totals every few seconds), the figures a desk user reads
// (base NPV by currency, quotes or curves bumped, trades valued, duration),
// and the tabs By curve and maturity (per curve, a bar per maturity; "By
// curve" for a parallel shift), Breakdown (by curve / sub-book / product /
// currency), By trade (paged, a drawer with the trade's own sensitivities)
// and Not included (the reasons in plain words). With "Show technical
// details" on, a last tab Diagnostics shows how the run was executed.
// Actions: Cancel, Export CSV.
import SnapshotWarnings from '../SnapshotWarnings';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import NotFoundState from '../../../../components/entity/NotFoundState';
import { SnapshotLinkChip } from '../../../../components/portfolio/SnapshotChips';
import { RunProgressBar, RunStatusChip } from '../../../../components/portfolio/RunStatus';
import BackLink from '../../../../components/ui/BackLink';
import Button, { buttonClass } from '../../../../components/ui/Button';
import ErrorBanner from '../../../../components/ui/ErrorBanner';
import Notice from '../../../../components/ui/Notice';
import PageShell from '../../../../components/ui/PageShell';
import { unwrapResult } from '../../../../lib/api/apiError';
import { cancelRun, formatAmount, formatDuration, getRunSummary, isActive, npvByCurrencyLines, progressUnit, wallMs, type RunSummary } from '../../../../lib/api/runs';
import { downloadSensitivityCsv, getSensitivitySummary, scenarioFailures, scenarioRefusals, sensitivityConfig, type SensitivitySummary } from '../../../../lib/api/sensitivities';
import RunDiagnosticsTab from '../RunDiagnosticsTab';
import { useShowTechnicalDetails } from '../../../../lib/portfolio/technicalDetails';
import { plainRunFailure } from '../../../../lib/portfolio/plainReasons';
import { formatTimestamp } from '../../../../lib/time';
import { runTitle } from '../RunsPage';
import type { RunPolling } from '../useRunPolling';
import SensitivityBreakdownTab from './SensitivityBreakdownTab';
import SensitivityLaddersTab from './SensitivityLaddersTab';
import SensitivityRefusalsTab from './SensitivityRefusalsTab';
import SensitivityTradesTab from './SensitivityTradesTab';

export type SensitivityTab = 'ladders' | 'breakdown' | 'trades' | 'refusals' | 'diagnostics';
const DESK_TABS: SensitivityTab[] = ['ladders', 'breakdown', 'trades', 'refusals'];
export const SUMMARY_POLL_MS = 5000;
/** While the run runs, the tabs re-read their rows at most this often. */
export const ROWS_REFRESH_MS = 5000;

function Kpi({ label, value, sub, testId, wide }: { label: string; value: ReactNode; sub?: ReactNode; testId?: string; wide?: boolean }) {
  return (
    <div className={`rounded-lg bg-surface-sunken p-3 ${wide ? 'col-span-2' : ''}`}>
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="mt-0.5 break-all font-mono text-sm font-semibold text-fg" data-testid={testId}>
        {value}
      </dd>
      {sub ? <div className="mt-0.5 text-[11px] text-fg-muted">{sub}</div> : null}
    </div>
  );
}

export const MODE_LABEL: Record<string, string> = { per_quote: 'per quote', parallel: 'parallel' };

/** "Sensitivity per 1 bp, by curve and maturity" / "Parallel shift of 1 bp, by curve". */
export function sensitivitySentence(mode: string | null | undefined, bumpBp: number | null | undefined): string {
  const bp = bumpBp ?? '—';
  return mode === 'parallel' ? `Parallel shift of ${bp} bp, by curve` : `Sensitivity per ${bp} bp, by curve and maturity`;
}

export default function SensitivityRunDetail({ id, polling }: { id: string; polling: RunPolling }) {
  const [params, setParams] = useSearchParams();
  const [technical] = useShowTechnicalDetails();
  const TABS: SensitivityTab[] = technical ? [...DESK_TABS, 'diagnostics'] : DESK_TABS;
  const tab: SensitivityTab = (TABS as string[]).includes(params.get('tab') ?? '') ? (params.get('tab') as SensitivityTab) : 'ladders';
  const { run, notFound, error, refresh, setRun } = polling;
  const [summary, setSummary] = useState<SensitivitySummary | null>(null);
  /** The base valuation's totals (its refused trades by code). */
  const [base, setBase] = useState<RunSummary | null>(null);
  const [summaryError, setSummaryError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<'cancel' | 'export' | null>(null);
  const status = run?.status;
  const active = isActive(status);

  const summaryAt = useRef(0);
  const loadSummary = useCallback(async () => {
    summaryAt.current = Date.now();
    const [res, baseRes] = await Promise.all([getSensitivitySummary(id, { quiet: true }), getRunSummary(id, { quiet: true })]);
    if (res.ok) {
      setSummary(res.data);
      setSummaryError(null);
    } else setSummaryError(res);
    if (baseRes.ok) setBase(baseRes.data);
  }, [id]);
  useEffect(() => {
    if (!run) return;
    if (!active || Date.now() - summaryAt.current >= SUMMARY_POLL_MS) void loadSummary();
  }, [run?.progress.overall_done ?? run?.progress.done, status, loadSummary]);

  // Rows: re-read while the run runs (throttled), once more at the end.
  const [rowsKey, setRowsKey] = useState('0');
  const rowsAt = useRef(0);
  // Scenario passes keep the run moving after the base valuation is done.
  const done = run?.progress.overall_done ?? run?.progress.done ?? 0;
  useEffect(() => {
    if (!run) return;
    if (!active) {
      setRowsKey(`final:${status}:${done}`);
      return;
    }
    if (Date.now() - rowsAt.current >= ROWS_REFRESH_MS) {
      rowsAt.current = Date.now();
      setRowsKey(`live:${done}`);
    }
  }, [done, active, status]);

  const setTab = (next: SensitivityTab) =>
    setParams(prev => {
      const p = new URLSearchParams(prev);
      if (next === 'ladders') p.delete('tab');
      else p.set('tab', next);
      p.delete('page');
      return p;
    });

  const act = async (what: 'cancel' | 'export', fn: () => Promise<void>) => {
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

  if (notFound) {
    return (
      <PageShell title="Run">
        <NotFoundState title="This run does not exist" message="It may belong to another user, or the link is wrong." backTo="/portfolio/runs" backLabel="Back to runs" />
      </PageShell>
    );
  }
  if (!run) {
    return (
      <PageShell title="Run">
        {error ? <ErrorBanner error={error} title="Could not load the run" /> : null}
      </PageShell>
    );
  }

  const cfg = sensitivityConfig(run);
  const bumpBp = summary?.bump_bp ?? cfg.bumpBp;
  const mode = summary?.mode ?? cfg.mode;
  const sc = summary?.scenarios ?? {};
  const baseLines = npvByCurrencyLines(summary?.base_npv_by_currency ?? undefined);
  const unit = progressUnit(run)[1];
  const tradeErrors = base?.errors ?? [];
  const refusals = scenarioRefusals(summary?.scenario_list);
  const failures = scenarioFailures(summary?.scenario_list);
  const unsupported = summary?.unsupported ?? {};
  const unsupportedCount = Object.values(unsupported).reduce((a, b) => a + b, 0);
  const refusalsCount =
    (sc.refused ?? refusals.reduce((acc, r) => acc + r.count, 0)) + failures.reduce((acc, r) => acc + r.trades, 0) + unsupportedCount + tradeErrors.reduce((acc, e) => acc + e.count, 0);
  const n = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString('en-US'));

  const doCancel = () =>
    act('cancel', async () => {
      setRun(unwrapResult(await cancelRun(id)));
      setNotice('Cancel requested: the run stops shortly; the sensitivities so far are kept.');
      refresh();
    });
  const doExport = () =>
    act('export', async () => {
      unwrapResult(await downloadSensitivityCsv(id, `sensitivities-${runTitle(run).replace(/[^A-Za-z0-9]+/g, '-')}-${run.as_of}-${id.slice(0, 8)}.csv`));
    });

  return (
    <PageShell title={`Sensitivities · ${runTitle(run)}`} width="full">
      <BackLink label="Runs" to="/portfolio/runs" className="mb-4 flex items-center gap-1 text-sm text-fg-muted hover:text-fg" />
      <header className="mb-5 flex flex-wrap items-start justify-between gap-4" data-testid="run-header">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold text-fg" data-testid="run-title">
              Sensitivities of{' '}
              <Link to={`/portfolio/books/${run.book_id}`} className="hover:text-accent hover:underline">
                {runTitle(run)}
              </Link>
            </h1>
            <RunStatusChip status={run.status} cancelRequested={run.cancel_requested} />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
            {run.market_snapshot_id ? <SnapshotLinkChip id={run.market_snapshot_id} name={run.market_snapshot_name} asOf={run.as_of} /> : null}
            <span data-testid="sensitivity-settings">
              {sensitivitySentence(mode, bumpBp)}
              {cfg.curveIds?.length ? ` · ${cfg.curveIds.length} chosen ${cfg.curveIds.length === 1 ? 'curve' : 'curves'}` : ' · every curve the book uses'}
            </span>
            <span>
              queued {formatTimestamp(run.created_at)}
              {run.created_by ? ` by ${run.created_by}` : ''}
            </span>
            {technical && run.engine_version ? <span>engine {run.engine_version}</span> : null}
            {technical ? <span className="font-mono">run {run.id.slice(0, 8)}</span> : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {active ? (
            <Button variant="danger" onClick={() => void doCancel()} disabled={busy !== null || run.cancel_requested} data-testid="run-cancel">
              {run.cancel_requested || busy === 'cancel' ? 'Cancelling…' : 'Cancel run'}
            </Button>
          ) : null}
          <Button onClick={() => void doExport()} disabled={busy !== null || run.progress.done === 0} data-testid="sensitivity-export">
            {busy === 'export' ? 'Exporting…' : 'Export CSV'}
          </Button>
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
          <p className="font-medium text-error">The sensitivities did not finish.</p>
          <p className="mt-1 text-fg">{plainRunFailure(run.error.code)}</p>
          {technical ? (
            <p className="mt-1 font-mono text-xs text-fg-muted" data-testid="run-error-code">
              {run.error.code ?? 'run_failed'}: {run.error.message ?? ''}
            </p>
          ) : null}
        </div>
      ) : null}

      <SnapshotWarnings warnings={run.snapshot_warnings} technical={technical} />
      <section className="mb-5 rounded-xl border border-line bg-surface-raised p-5" aria-label="Run figures" data-testid="sensitivity-kpis">
        <div className="mb-4">
          <RunProgressBar progress={run.progress} status={run.status} unit={unit} />
        </div>
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-5">
          <Kpi
            wide
            label={`Base NPV${active ? ' so far' : ''}`}
            testId="sensitivity-base-npv"
            value={
              baseLines.length ? (
                <span className="flex flex-col">
                  {baseLines.map(l => (
                    <span key={l.currency}>
                      {formatAmount(l.value)} {l.currency}
                    </span>
                  ))}
                </span>
              ) : (
                '—'
              )
            }
            sub="by trade currency"
          />
          <Kpi
            label={mode === 'parallel' ? 'Curves bumped' : 'Quotes bumped'}
            testId="sensitivity-bumped"
            value={
              <span data-testid="sensitivity-scenarios" data-total={sc.total ?? ''}>
                {sc.total == null ? '—' : `${n(Math.max(0, (sc.total ?? 0) - (sc.refused ?? 0)))} of ${n(sc.total)}`}
              </span>
            }
            sub={sc.refused ? <span className="text-warn">{n(sc.refused)} could not be bumped</span> : 'all bumped'}
          />
          <Kpi label="Duration" testId="sensitivity-wall" value={formatDuration(wallMs(run))} sub={active ? 'so far' : undefined} />
          <Kpi
            label="Trades valued"
            testId="sensitivity-trade-counts"
            value={
              summary?.base_counts ? (
                <span>
                  <span className="text-ok">{n(summary.base_counts.priced)}</span> of {n(run.progress.total)}
                </span>
              ) : (
                '—'
              )
            }
            sub={
              summary?.base_counts ? (
                <span className={unpriced(summary) || unsupportedCount ? 'text-warn' : ''}>
                  {unpriced(summary) ? `${n(unpriced(summary))} not valued` : 'every trade valued'}
                  {unsupportedCount ? ` · ${n(unsupportedCount)} not affected by a curve bump` : ''}
                </span>
              ) : undefined
            }
          />
        </dl>
        {summaryError ? <p className="mt-2 text-xs text-warn">The totals could not be read; they refresh with the run.</p> : null}
      </section>

      <div className="mb-4 flex gap-1 border-b border-line" role="tablist" aria-label="Sensitivity views">
        {TABS.map(k => {
          const label =
            k === 'ladders'
              ? mode === 'parallel'
                ? 'By curve'
                : 'By curve and maturity'
              : k === 'breakdown'
                ? 'Breakdown'
                : k === 'trades'
                  ? 'By trade'
                  : k === 'diagnostics'
                    ? 'Diagnostics'
                    : `Not included${refusalsCount ? ` (${refusalsCount.toLocaleString('en-US')})` : ''}`;
          return (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              onClick={() => setTab(k)}
              className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === k ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg'}`}
              data-testid={`sensitivity-tab-${k}`}
            >
              {label}
            </button>
          );
        })}
      </div>

      {tab === 'ladders' ? (
        <SensitivityLaddersTab runId={id} mode={mode} parallel={summary?.curves} reloadKey={rowsKey} bumpBp={bumpBp} />
      ) : tab === 'breakdown' ? (
        <SensitivityBreakdownTab runId={id} reloadKey={rowsKey} bumpBp={bumpBp} />
      ) : tab === 'trades' ? (
        <SensitivityTradesTab runId={id} reloadKey={rowsKey} bumpBp={bumpBp} mode={mode} />
      ) : tab === 'diagnostics' ? (
        <RunDiagnosticsTab run={run} sensitivity={summary} />
      ) : (
        <SensitivityRefusalsTab scenarioRefusals={refusals} scenarioFailures={failures} unsupported={unsupported} tradeErrors={tradeErrors} loading={!summary} />
      )}
    </PageShell>
  );
}

function unpriced(s: SensitivitySummary): number {
  const c = s.base_counts ?? {};
  return (c.refused ?? 0) + (c.failed ?? 0) + (c.timed_out ?? 0);
}
