// Portfolio → P&L: P&L reports, newest first. Each row shows the book, A → B
// dates, the total P&L (in the book currency, else per trade currency), the
// status with a live progress bar while it is queued or running (the active
// rows are re-read every second), the line counts and who queued it when.
// "New P&L report" opens the dialog (`?new=1&book=` opens it on a book).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import PagedEntityList, { type PagedListColumn, type PagedResult } from '../../../components/entity/PagedEntityList';
import type { EntityRowAction } from '../../../components/entity/EntityListPage';
import { RunStatusChip, runStatusLabel } from '../../../components/portfolio/RunStatus';
import Button from '../../../components/ui/Button';
import { useConfirmDialog } from '../../../components/ui/ConfirmDialog';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import { unwrapResult } from '../../../lib/api/apiError';
import {
  deletePnlReport,
  downloadPnlCsv,
  formatPnl,
  getPnlReport,
  isReportActive,
  listPnlReports,
  PNL_STATUSES,
  reportFilename,
  reportTitle,
  type PnlReport,
  type PnlStatus,
} from '../../../lib/api/pnl';
import type { TradeListQuery } from '../../../lib/api/tradeList';
import { formatTimestamp } from '../../../lib/time';
import NewPnlReportDialog from './NewPnlReportDialog';
import { ReportProgress } from './pnlUi';
import { PNL_POLL_MS } from './usePnlPolling';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

const INPUT = 'rounded-lg border border-line-strong bg-surface-sunken px-2.5 py-1.5 text-sm text-fg focus:border-accent focus:outline-none';

export function TotalCell({ report }: { report: PnlReport }) {
  if (report.status !== 'done') return <span className="text-fg-muted">—</span>;
  const pnl = report.totals?.pnl;
  if (pnl !== null && pnl !== undefined) {
    return (
      <span className={`font-mono text-xs font-semibold ${pnl < 0 ? 'text-error' : pnl > 0 ? 'text-ok' : ''}`} data-testid="pnl-row-total">
        {formatPnl(pnl)} {report.reporting_currency}
      </span>
    );
  }
  // The list leaves out the per-currency totals: say why there is no single figure.
  const byCcy = Object.entries(report.totals?.by_currency ?? {});
  if (byCcy.length) {
    return (
      <span className="flex flex-col font-mono text-xs" data-testid="pnl-row-total">
        {byCcy.map(([c, v]) => (
          <span key={c}>
            {formatPnl(v.pnl)} {c}
          </span>
        ))}
      </span>
    );
  }
  return (
    <span className="text-xs text-warn" data-testid="pnl-row-total">
      {report.fx_missing ? 'per currency (no FX)' : '—'}
    </span>
  );
}

export default function PnlReportsPage() {
  const [technical] = useShowTechnicalDetails();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const status = (PNL_STATUSES as string[]).includes(params.get('status') ?? '') ? (params.get('status') as PnlStatus) : undefined;
  const showNew = params.get('new') === '1';
  const [rows, setRows] = useState<PnlReport[]>([]);
  const [live, setLive] = useState<Map<string, PnlReport>>(new Map());
  const [reloadKey, setReloadKey] = useState(0);
  const [actionError, setActionError] = useState<unknown>(null);
  const { confirm, dialog } = useConfirmDialog();

  const setParam = (changes: Record<string, string | undefined>) =>
    setParams(prev => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(changes)) {
        if (v) next.set(k, v);
        else next.delete(k);
      }
      return next;
    });

  const load = useCallback(
    async (query: TradeListQuery): Promise<PagedResult<PnlReport>> => {
      const page = unwrapResult(await listPnlReports({ bookId: query.bookId, status, limit: query.limit, offset: query.offset }));
      const items = page.items ?? [];
      const hasMore = !!page.page?.has_more;
      return { items, hasMore, total: hasMore ? null : query.offset + items.length, totalIsLowerBound: false, filtersSupported: true };
    },
    [status],
  );

  const onRows = useCallback((items: PnlReport[]) => {
    setRows(items);
    setLive(new Map());
  }, []);
  const current = useCallback((r: PnlReport) => live.get(r.id) ?? r, [live]);

  // Re-read the active rows every second until they finish.
  const liveRef = useRef(live);
  liveRef.current = live;
  const activeIds = useMemo(() => rows.filter(r => isReportActive((live.get(r.id) ?? r).status)).map(r => r.id), [rows, live]);
  const activeKey = activeIds.join(',');
  useEffect(() => {
    if (!activeKey) return;
    let alive = true;
    const timer = setTimeout(async () => {
      const answers = await Promise.all(activeKey.split(',').map(id => getPnlReport(id, { quiet: true })));
      if (!alive) return;
      const next = new Map(liveRef.current);
      answers.forEach(res => {
        if (res.ok) next.set(res.data.id, res.data);
      });
      setLive(next);
    }, PNL_POLL_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [activeKey, live]);

  const columns: PagedListColumn<PnlReport>[] = [
    {
      key: 'book',
      header: 'Book',
      render: r => (
        <span className="flex flex-col">
          <span>{reportTitle(r)}</span>
          <span className="text-[11px] font-normal text-fg-muted">
            Report {r.id.slice(0, 8)}
            {r.explain_by_factor ? ' · factor split' : ''}
          </span>
        </span>
      ),
      className: 'min-w-[14rem]',
    },
    {
      key: 'dates',
      header: 'A → B',
      render: r => (
        <span className="whitespace-nowrap font-mono text-xs" data-testid="pnl-row-dates">
          {r.as_of_a} → {r.as_of_b}
        </span>
      ),
    },
    { key: 'total', header: 'P&L', align: 'right', render: raw => <TotalCell report={current(raw)} /> },
    {
      key: 'status',
      header: 'Status',
      render: raw => {
        const r = current(raw);
        return (
          <span className="flex min-w-[11rem] flex-col items-start gap-1">
            <RunStatusChip status={r.status} />
            {isReportActive(r.status) ? <ReportProgress report={r} compact /> : null}
            {r.status === 'failed' && r.error?.code && technical ? <span className="font-mono text-[11px] text-error">{r.error.code}</span> : null}
          </span>
        );
      },
    },
    {
      key: 'lines',
      header: 'Lines',
      align: 'right',
      render: raw => {
        const c = current(raw).counts;
        if (!c) return '—';
        return (
          <span className="whitespace-nowrap tabular-nums text-xs" title="Explained / residual / excluded">
            <span className="text-ok">{c.ok.toLocaleString('en-US')}</span> / <span className={c.residual ? 'text-warn' : 'text-fg-muted'}>{c.residual.toLocaleString('en-US')}</span> /{' '}
            <span className={c.excluded ? 'text-error' : 'text-fg-muted'}>{c.excluded.toLocaleString('en-US')}</span>
          </span>
        );
      },
    },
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
    try {
      await what();
    } catch (err) {
      setActionError(err);
    }
  };

  const rowActions: EntityRowAction<PnlReport>[] = [
    { label: 'Open', onSelect: r => navigate(`/portfolio/pnl/${r.id}`) },
    {
      label: 'Export CSV',
      onSelect: r =>
        void act(async () => {
          if (current(r).status !== 'done') throw new Error(`The report is ${runStatusLabel(current(r).status).toLowerCase()}: nothing to export yet.`);
          unwrapResult(await downloadPnlCsv(r.id, reportFilename(r)));
        }),
    },
    {
      label: 'Delete',
      testId: 'pnl-row-delete',
      onSelect: r =>
        void act(async () => {
          const ok = await confirm({ title: `Delete the P&L report of ${reportTitle(r)} (${r.as_of_a} → ${r.as_of_b})?`, message: 'Runs A and B are kept.', confirmLabel: 'Delete', danger: true });
          if (!ok) return;
          unwrapResult(await deletePnlReport(r.id));
          setReloadKey(k => k + 1);
        }),
    },
  ];

  return (
    <>
      {dialog}
      <PagedEntityList<PnlReport>
        title="P&L"
        subtitle="How a book’s value moved between two valuation runs: carry, market move (by object on request), new, removed and amended trades, and what could not be priced."
        load={load}
        reloadKey={reloadKey}
        getId={r => r.id}
        getName={r => reportTitle(r)}
        columns={columns}
        rowHref={r => `/portfolio/pnl/${r.id}`}
        rowActions={rowActions}
        filters={['book']}
        search={false}
        noun={['report', 'reports']}
        emptyTitle="No P&L reports yet"
        emptyDescription="Create one from two snapshots or two finished runs of a book, or from a run page with “P&L vs previous run”."
        width="full"
        testId="pnl-list"
        onRows={onRows}
        toolbar={
          <span className="flex items-center gap-3">
            <button type="button" className="text-xs text-accent hover:underline" onClick={() => setReloadKey(k => k + 1)} data-testid="pnl-refresh">
              Refresh
            </button>
            <Button variant="primary" onClick={() => setParam({ new: '1' })} data-testid="pnl-new">
              New P&L report
            </Button>
          </span>
        }
        notices={actionError ? <ErrorBanner error={actionError} title="The action failed" /> : null}
        extraFiltered={!!status}
        onClearExtraFilters={() => setParam({ status: undefined })}
        extraFilters={
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            Status
            <select value={status ?? ''} onChange={e => setParam({ status: e.target.value || undefined })} className={INPUT} data-testid="filter-pnl-status">
              <option value="">Any</option>
              {PNL_STATUSES.map(s => (
                <option key={s} value={s}>
                  {runStatusLabel(s)}
                </option>
              ))}
            </select>
          </label>
        }
      />
      {showNew ? <NewPnlReportDialog initialBookId={params.get('book') ?? undefined} onClose={() => setParam({ new: undefined, book: undefined })} /> : null}
    </>
  );
}
