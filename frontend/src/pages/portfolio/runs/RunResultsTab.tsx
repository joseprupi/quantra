// The results of a run: one row per position, paged, filtered (status,
// product, sub-book, search on the trade name / ids / error code) and sorted
// by the API. A row opens its trade; the row menu shows the result (measures,
// error, flows) with its pricing-history row.
import { useCallback, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import PagedEntityList, { type PagedListColumn, type PagedResult } from '../../../components/entity/PagedEntityList';
import type { EntityRowAction } from '../../../components/entity/EntityListPage';
import { unwrapResult } from '../../../lib/api/apiError';
import {
  formatAmount,
  listRunResults,
  RESULT_SORT_KEYS,
  RESULT_STATUSES,
  resultStatusLabel,
  type ResultStatus,
  type RunResult,
} from '../../../lib/api/runs';
import { resultTradeHref, ResultStatusChip } from './resultUi';
import type { TradeListQuery } from '../../../lib/api/tradeList';
import { PRODUCTS, productLabel } from '../../../lib/portfolio/products';
import ResultDrawer from './ResultDrawer';
import { plainReason } from '../../../lib/portfolio/plainReasons';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

const INPUT = 'rounded-lg border border-line-strong bg-surface-sunken px-2.5 py-1.5 text-sm text-fg focus:border-accent focus:outline-none';

/** The results tab's own URL parameters (the list keeps q, sort, page, size, book). */
export const RESULT_STATUS_PARAM = 'rstatus';
export const RESULT_PRODUCT_PARAM = 'product';

export default function RunResultsTab({ runId, reloadKey, reportingCurrency }: { runId: string; reloadKey: unknown; reportingCurrency?: string | null }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const rawStatus = params.get(RESULT_STATUS_PARAM) ?? '';
  const status = (RESULT_STATUSES as string[]).includes(rawStatus) ? (rawStatus as ResultStatus) : undefined;
  const rawProduct = params.get(RESULT_PRODUCT_PARAM) ?? '';
  const productKind = PRODUCTS.some(p => p.kind === rawProduct) ? rawProduct : undefined;
  const [open, setOpen] = useState<RunResult | null>(null);
  const [technical] = useShowTechnicalDetails();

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
    async (query: TradeListQuery): Promise<PagedResult<RunResult>> => {
      const sort = query.sort ? `${query.sort.dir === 'desc' ? '-' : ''}${query.sort.key}` : undefined;
      const page = unwrapResult(
        await listRunResults(runId, { status, productKind, bookId: query.bookId, q: query.q, sort, limit: query.limit, offset: query.offset }),
      );
      return {
        items: page.items ?? [],
        hasMore: !!page.page?.has_more,
        total: page.page?.total ?? null,
        totalIsLowerBound: page.page?.total_exact === false,
        filtersSupported: true,
      };
    },
    [runId, status, productKind],
  );

  const columns: PagedListColumn<RunResult>[] = [
    {
      key: 'trade',
      header: 'Trade',
      sortKey: 'trade_name',
      render: r => <span data-testid="result-trade">{r.trade_name || <span className="text-fg-muted">{`Deleted trade ${r.trade_id.slice(0, 8)}`}</span>}</span>,
      className: 'min-w-[14rem]',
    },
    { key: 'product', header: 'Product', sortKey: 'product_kind', render: r => productLabel(r.product_kind), className: 'whitespace-nowrap' },
    { key: 'book', header: 'Book', sortKey: 'book', render: r => r.book_name ?? '—', className: 'whitespace-nowrap' },
    { key: 'quantity', header: 'Qty', sortKey: 'quantity', align: 'right', render: r => r.quantity.toLocaleString('en-US') },
    {
      key: 'npv',
      header: 'NPV',
      sortKey: 'npv',
      align: 'right',
      render: r => <span data-testid="result-npv-cell">{formatAmount(r.npv)}</span>,
      className: 'whitespace-nowrap',
    },
    { key: 'currency', header: 'Ccy', sortKey: 'currency', render: r => r.currency ?? '—' },
    {
      key: 'position_npv',
      header: 'Position NPV',
      sortKey: 'position_npv',
      align: 'right',
      render: r => formatAmount(r.position_npv),
      className: 'whitespace-nowrap',
    },
    {
      key: 'reporting',
      header: `In ${reportingCurrency ?? 'book currency'}`,
      sortKey: 'npv_reporting',
      align: 'right',
      render: r =>
        r.fx_missing ? (
          <span className="text-xs text-warn" title={`No ${r.currency}/${r.reporting_currency ?? reportingCurrency} rate in the snapshot`}>
            no FX rate
          </span>
        ) : (
          formatAmount(r.npv_reporting)
        ),
      className: 'whitespace-nowrap',
    },
    { key: 'status', header: 'Status', sortKey: 'status', render: r => <ResultStatusChip status={r.status} /> },
    {
      key: 'error',
      header: 'Why not valued',
      render: r => {
        if (!r.error) return '';
        const reason = (r.status === 'timed_out' ? plainReason('timed_out') : plainReason(r.error.code, r.error.details, r.error.field, r.error.cause)).text;
        return (
          <span className="block max-w-md text-xs" title={reason} data-testid="result-reason">
            <span className="block text-fg">{reason}</span>
            {technical ? (
              <span className="block truncate font-mono text-fg-muted" title={r.error.message}>
                {r.error.code}
                {r.error.field ? ` · ${r.error.field}` : ''}
              </span>
            ) : null}
          </span>
        );
      },
    },
  ];

  const rowActions: EntityRowAction<RunResult>[] = [
    { label: 'Show result', testId: 'result-row-show', onSelect: r => setOpen(r) },
    {
      label: 'Open trade',
      onSelect: r => {
        const href = resultTradeHref(r);
        if (href) navigate(href);
      },
    },
  ];

  return (
    <>
      <PagedEntityList<RunResult>
        title="Results"
        embedded
        load={load}
        reloadKey={reloadKey}
        getId={r => r.position_id}
        getName={r => r.trade_name ?? r.trade_id}
        columns={columns}
        rowHref={resultTradeHref}
        rowActions={rowActions}
        filters={['book']}
        sortKeys={RESULT_SORT_KEYS}
        searchPlaceholder="Search trades (name or id)  /"
        noun={['result', 'results']}
        emptyTitle="No results yet"
        emptyDescription="Results appear as the trades are valued."
        testId="run-results"
        extraFiltered={!!(status || productKind)}
        onClearExtraFilters={() => setParam({ [RESULT_STATUS_PARAM]: undefined, [RESULT_PRODUCT_PARAM]: undefined })}
        extraFilters={
          <>
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              Status
              <select value={status ?? ''} onChange={e => setParam({ [RESULT_STATUS_PARAM]: e.target.value || undefined })} className={INPUT} data-testid="filter-result-status">
                <option value="">Any</option>
                {RESULT_STATUSES.map(s => (
                  <option key={s} value={s}>
                    {resultStatusLabel(s)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              Product
              <select value={productKind ?? ''} onChange={e => setParam({ [RESULT_PRODUCT_PARAM]: e.target.value || undefined })} className={INPUT} data-testid="filter-result-product">
                <option value="">Any</option>
                {PRODUCTS.map(p => (
                  <option key={p.kind} value={p.kind}>
                    {p.plural}
                  </option>
                ))}
              </select>
            </label>
          </>
        }
      />
      {open ? <ResultDrawer result={open} onClose={() => setOpen(null)} /> : null}
    </>
  );
}
