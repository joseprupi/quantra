// Portfolio → Runs: valuations, P&L revaluations and sensitivities, newest
// first. Each row shows the book, the snapshot (and its as-of), the status
// with a live progress bar while the run is queued or running (the rows that
// are active are re-read every second), how many trades were valued, the
// duration, and who queued it when. Filters: book, kind, status, as-of range
// (in the URL). Maintenance runs (`block_build`) are not listed; with "Show
// technical details" on, a "Show maintenance runs" filter lists them.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import PagedEntityList, { type PagedListColumn, type PagedResult } from '../../../components/entity/PagedEntityList';
import type { EntityRowAction } from '../../../components/entity/EntityListPage';
import { RunProgressBar, RunStatusChip, runStatusLabel } from '../../../components/portfolio/RunStatus';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import Notice from '../../../components/ui/Notice';
import { unwrapResult } from '../../../lib/api/apiError';
import {
  cancelRun,
  downloadRunCsv,
  formatDuration,
  getRun,
  isActive,
  listRuns,
  progressUnit,
  rerunFailed,
  DESK_RUN_KINDS,
  RUN_KINDS,
  RUN_STATUSES,
  runKind,
  runKindLabel,
  unpricedCount,
  wallMs,
  type RunKind,
  type RunResponse,
  type RunStatus,
} from '../../../lib/api/runs';
import type { TradeListQuery } from '../../../lib/api/tradeList';
import { formatTimestamp } from '../../../lib/time';
import { POLL_MS } from './useRunPolling';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

/** The URL flag of the "Show maintenance runs" filter (technical details only). */
export const MAINTENANCE_PARAM = 'maintenance';

const INPUT = 'rounded-lg border border-line-strong bg-surface-sunken px-2.5 py-1.5 text-sm text-fg focus:border-accent focus:outline-none';
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function runTitle(run: Pick<RunResponse, 'book_name' | 'book_id'>): string {
  return run.book_name || `Book ${run.book_id.slice(0, 8)}`;
}

function Counts({ run }: { run: RunResponse }) {
  const p = run.progress;
  const not = unpricedCount(p);
  return (
    <span className="flex flex-col items-end whitespace-nowrap tabular-nums" data-testid="run-counts">
      <span>
        <span className="text-ok">{p.priced.toLocaleString('en-US')}</span> of {p.total.toLocaleString('en-US')}
      </span>
      {not ? <span className="text-[11px] text-warn">{not.toLocaleString('en-US')} not valued</span> : null}
    </span>
  );
}

export default function RunsPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [technical] = useShowTechnicalDetails();
  const showMaintenance = technical && params.get(MAINTENANCE_PARAM) === '1';
  const kindChoices: RunKind[] = showMaintenance ? RUN_KINDS : DESK_RUN_KINDS;
  const status = (RUN_STATUSES as string[]).includes(params.get('status') ?? '') ? (params.get('status') as RunStatus) : undefined;
  const kind = (kindChoices as string[]).includes(params.get('kind') ?? '') ? (params.get('kind') as RunKind) : undefined;
  const dateFrom = ISO.test(params.get('afrom') ?? '') ? params.get('afrom')! : undefined;
  const dateTo = ISO.test(params.get('ato') ?? '') ? params.get('ato')! : undefined;
  const [rows, setRows] = useState<RunResponse[]>([]);
  const [live, setLive] = useState<Map<string, RunResponse>>(new Map());
  const [reloadKey, setReloadKey] = useState(0);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const setParam = (changes: Record<string, string | undefined>) =>
    setParams(prev => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(changes)) {
        if (v) next.set(k, v);
        else next.delete(k);
      }
      next.delete('page');
      return next;
    });

  const load = useCallback(
    async (query: TradeListQuery): Promise<PagedResult<RunResponse>> => {
      const page = unwrapResult(await listRuns({ bookId: query.bookId, kind: kind ?? 'all', status, dateFrom, dateTo, limit: query.limit, offset: query.offset }));
      const all = page.items ?? [];
      const hasMore = !!page.page?.has_more;
      // Maintenance runs are left out unless asked for (the route has no "every kind but" filter: the page is filtered here).
      const hideMaintenance = !kind && !showMaintenance;
      const items = hideMaintenance ? all.filter(r => runKind(r) !== 'block_build') : all;
      // The list route does not count; the last page tells the total (not when rows were left out here).
      const total = hasMore || hideMaintenance ? null : query.offset + items.length;
      return { items, hasMore, total, totalIsLowerBound: false, filtersSupported: true };
    },
    [kind, status, dateFrom, dateTo, showMaintenance],
  );

  const onRows = useCallback((items: RunResponse[]) => {
    setRows(items);
    setLive(new Map());
  }, []);

  const current = useCallback((run: RunResponse) => live.get(run.id) ?? run, [live]);

  // Re-read the active rows every second until they finish.
  const liveRef = useRef(live);
  liveRef.current = live;
  const activeIds = useMemo(() => rows.filter(r => isActive((live.get(r.id) ?? r).status)).map(r => r.id), [rows, live]);
  const activeKey = activeIds.join(',');
  useEffect(() => {
    if (!activeKey) return;
    let alive = true;
    const timer = setTimeout(async () => {
      const ids = activeKey.split(',');
      const answers = await Promise.all(ids.map(id => getRun(id, { quiet: true })));
      if (!alive) return;
      const next = new Map(liveRef.current);
      answers.forEach(res => {
        if (res.ok) next.set(res.data.id, res.data);
      });
      setLive(next);
    }, POLL_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [activeKey, live]);

  const columns: PagedListColumn<RunResponse>[] = [
    {
      key: 'book',
      header: 'Book',
      render: r => (
        <span className="flex flex-col">
          <span>{runTitle(r)}</span>
          <span className="text-[11px] font-normal text-fg-muted">
            {technical ? `Run ${r.id.slice(0, 8)}` : ''}
            {technical && r.source_run_id ? ' · ' : ''}
            {r.source_run_id ? 'rerun of the trades not valued' : ''}
          </span>
        </span>
      ),
      className: 'min-w-[14rem]',
    },
    {
      key: 'kind',
      header: 'Kind',
      render: r => (
        <span className="whitespace-nowrap text-xs" data-testid="run-kind" data-kind={runKind(r)}>
          {runKindLabel(runKind(r))}
        </span>
      ),
    },
    {
      key: 'snapshot',
      header: 'Snapshot',
      render: r => (
        <span className="flex flex-col">
          <span className="text-fg">{r.market_snapshot_name || (r.market_snapshot_id ? r.market_snapshot_id.slice(0, 8) : '—')}</span>
          {r.as_of ? <span className="text-[11px] text-fg-muted">as of {r.as_of}</span> : null}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: raw => {
        const r = current(raw);
        return (
          <span className="flex min-w-[10rem] flex-col items-start gap-1">
            <RunStatusChip status={r.status} cancelRequested={r.cancel_requested} />
            {isActive(r.status) ? <RunProgressBar progress={r.progress} status={r.status} compact unit={progressUnit(r)[1]} /> : null}
          </span>
        );
      },
    },
    {
      key: 'trades',
      header: 'Size',
      align: 'right',
      render: raw => {
        const r = current(raw);
        return (
          <span className="whitespace-nowrap tabular-nums">
            {r.progress.total.toLocaleString('en-US')} <span className="text-[11px] text-fg-muted">{progressUnit(r)[r.progress.total === 1 ? 0 : 1]}</span>
          </span>
        );
      },
    },
    { key: 'counts', header: 'Trades valued', align: 'right', render: raw => <Counts run={current(raw)} /> },
    { key: 'wall', header: 'Duration', align: 'right', render: raw => formatDuration(wallMs(current(raw))) },
    {
      key: 'created',
      header: 'Queued',
      render: r => (
        <span className="flex flex-col whitespace-nowrap text-xs">
          <span>{formatTimestamp(r.created_at)}</span>
          <span className="text-fg-muted">{r.created_by ?? ''}</span>
        </span>
      ),
    },
  ];

  const act = async (what: () => Promise<void>) => {
    setActionError(null);
    setNotice(null);
    try {
      await what();
    } catch (err) {
      setActionError(err);
    }
  };

  const rowActions: EntityRowAction<RunResponse>[] = [
    { label: 'Open', onSelect: r => navigate(`/portfolio/runs/${r.id}`) },
    {
      label: 'Cancel run',
      testId: 'run-row-cancel',
      onSelect: r =>
        void act(async () => {
          if (!isActive(current(r).status)) throw new Error(`The run is ${runStatusLabel(current(r).status).toLowerCase()}: nothing to cancel.`);
          const next = unwrapResult(await cancelRun(r.id));
          setLive(m => new Map(m).set(next.id, next));
          setNotice('Cancel requested: the run stops shortly; the results so far are kept.');
        }),
    },
    {
      label: 'Rerun not valued',
      testId: 'run-row-rerun',
      onSelect: r =>
        void act(async () => {
          const next = unwrapResult(await rerunFailed(r.id));
          navigate(`/portfolio/runs/${next.id}`);
        }),
    },
    {
      label: 'Export CSV',
      onSelect: r =>
        void act(async () => {
          unwrapResult(await downloadRunCsv(r.id, `${runTitle(r).replace(/[^A-Za-z0-9]+/g, '-')}-${r.as_of}-${r.id.slice(0, 8)}.csv`));
        }),
    },
  ];

  const extraFiltered = !!(kind || status || dateFrom || dateTo || showMaintenance);

  return (
    <PagedEntityList<RunResponse>
      title="Runs"
      subtitle="Valuations, P&L revaluations and sensitivities of your books on a market snapshot. Start one from Books."
      load={load}
      reloadKey={reloadKey}
      getId={r => r.id}
      getName={r => runTitle(r)}
      columns={columns}
      rowHref={r => `/portfolio/runs/${r.id}`}
      rowActions={rowActions}
      filters={['book']}
      search={false}
      noun={['run', 'runs']}
      emptyTitle="No runs yet"
      emptyDescription="Open Books and choose “Value book…” on a book: the run is queued and shows here."
      width="full"
      testId="runs-list"
      onRows={onRows}
      toolbar={
        <button type="button" className="text-xs text-accent hover:underline" onClick={() => setReloadKey(k => k + 1)} data-testid="runs-refresh">
          Refresh
        </button>
      }
      notices={
        <>
          {actionError ? <ErrorBanner error={actionError} title="The action failed" /> : null}
          {notice ? (
            <Notice className="mb-3" onDismiss={() => setNotice(null)}>
              {notice}
            </Notice>
          ) : null}
        </>
      }
      extraFiltered={extraFiltered}
      onClearExtraFilters={() => setParam({ kind: undefined, status: undefined, afrom: undefined, ato: undefined, [MAINTENANCE_PARAM]: undefined })}
      extraFilters={
        <>
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            Kind
            <select value={kind ?? ''} onChange={e => setParam({ kind: e.target.value || undefined })} className={INPUT} data-testid="filter-run-kind">
              <option value="">Any</option>
              {kindChoices.map(k => (
                <option key={k} value={k}>
                  {runKindLabel(k)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            Status
            <select value={status ?? ''} onChange={e => setParam({ status: e.target.value || undefined })} className={INPUT} data-testid="filter-run-status">
              <option value="">Any</option>
              {RUN_STATUSES.map(s => (
                <option key={s} value={s}>
                  {runStatusLabel(s)}
                </option>
              ))}
            </select>
          </label>
          {technical ? (
            <label className="flex items-center gap-2 self-end pb-2 text-xs text-fg-muted">
              <input
                type="checkbox"
                checked={showMaintenance}
                onChange={e => setParam({ [MAINTENANCE_PARAM]: e.target.checked ? '1' : undefined, kind: e.target.checked ? kind : kind === 'block_build' ? undefined : kind })}
                data-testid="filter-run-maintenance"
              />
              Show maintenance runs
            </label>
          ) : null}
          <fieldset className="flex flex-col gap-1 text-xs text-fg-muted" data-testid="filter-run-asof">
            <legend className="mb-1">As of</legend>
            <span className="flex items-center gap-1">
              <input type="date" value={dateFrom ?? ''} onChange={e => setParam({ afrom: e.target.value || undefined })} aria-label="As of from" className={INPUT} />
              <span aria-hidden="true">–</span>
              <input type="date" value={dateTo ?? ''} onChange={e => setParam({ ato: e.target.value || undefined })} aria-label="As of to" className={INPUT} />
            </span>
          </fieldset>
        </>
      }
    />
  );
}
