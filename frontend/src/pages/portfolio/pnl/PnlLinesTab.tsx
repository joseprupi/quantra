// A report's lines: one per trade, paged, filtered (status, category,
// product, currency, sub-book, search on trade name / counterparty / ids /
// error code) and sorted by the API (largest |P&L| first by default). A row
// opens its trade; the row menu opens the trade's result in run A, run B or
// the roll pass.
import { useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import PagedEntityList, { type PagedListColumn, type PagedResult } from '../../../components/entity/PagedEntityList';
import type { EntityRowAction } from '../../../components/entity/EntityListPage';
import { unwrapResult } from '../../../lib/api/apiError';
import {
  driverLabel,
  formatPnl,
  LINE_CATEGORIES,
  LINE_SORT_KEYS,
  LINE_STATUSES,
  listPnlLines,
  type LineCategory,
  type LineStatus,
  type PnlFactor,
  type PnlLine,
  type PnlReport,
} from '../../../lib/api/pnl';
import type { TradeListQuery, TradeSortKey } from '../../../lib/api/tradeList';
import { PRODUCTS, productLabel, tradeHref } from '../../../lib/portfolio/products';
import { LineCategoryChip, LineStatusChip } from './pnlUi';
import { plainReason, type ErrorCause } from '../../../lib/portfolio/plainReasons';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

const INPUT = 'rounded-lg border border-line-strong bg-surface-sunken px-2.5 py-1.5 text-sm text-fg focus:border-accent focus:outline-none';

/** The lines tab's own URL parameters (the list keeps q, sort, page, size, book). */
export const LINE_STATUS_PARAM = 'lstatus';
export const LINE_CATEGORY_PARAM = 'lcat';
export const LINE_PRODUCT_PARAM = 'product';
export const LINE_CURRENCY_PARAM = 'lccy';

const DEFAULT_SORT = { key: 'abs_pnl' as TradeSortKey, dir: 'desc' as const };

/** A run's results filtered on one trade. */
export function runResultHref(runId: string | null | undefined, tradeId: string): string | undefined {
  return runId ? `/portfolio/runs/${encodeURIComponent(runId)}?q=${encodeURIComponent(tradeId)}` : undefined;
}

export default function PnlLinesTab({ report, reloadKey }: { report: PnlReport; reloadKey?: unknown }) {
  const navigate = useNavigate();
  const [technical] = useShowTechnicalDetails();
  const [params, setParams] = useSearchParams();
  const rawStatus = params.get(LINE_STATUS_PARAM) ?? '';
  const status = (LINE_STATUSES as string[]).includes(rawStatus) ? (rawStatus as LineStatus) : undefined;
  const rawCat = params.get(LINE_CATEGORY_PARAM) ?? '';
  const category = (LINE_CATEGORIES as string[]).includes(rawCat) ? (rawCat as LineCategory) : undefined;
  const rawProduct = params.get(LINE_PRODUCT_PARAM) ?? '';
  const productKind = PRODUCTS.some(p => p.kind === rawProduct) ? rawProduct : undefined;
  const rawCcy = (params.get(LINE_CURRENCY_PARAM) ?? '').toUpperCase();
  const currency = /^[A-Z]{3}$/.test(rawCcy) ? rawCcy : undefined;
  const currencies = Object.keys(report.totals?.by_currency ?? {}).sort();
  const factors: PnlFactor[] = report.explain?.factors ?? [];
  const unit = report.reporting_currency ?? 'book currency';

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
    async (query: TradeListQuery): Promise<PagedResult<PnlLine>> => {
      const sort = query.sort ? `${query.sort.dir === 'desc' ? '-' : ''}${query.sort.key}` : undefined;
      const page = unwrapResult(
        await listPnlLines(report.id, { status, category, productKind, currency, bookId: query.bookId, q: query.q, sort, limit: query.limit, offset: query.offset }),
      );
      return {
        items: page.items ?? [],
        hasMore: !!page.page?.has_more,
        total: page.page?.total ?? null,
        totalIsLowerBound: page.page?.total_exact === false,
        filtersSupported: true,
      };
    },
    [report.id, status, category, productKind, currency],
  );

  const amount = (v: number | null | undefined) => <span className="font-mono text-xs">{formatPnl(v)}</span>;

  const columns: PagedListColumn<PnlLine>[] = [
    {
      key: 'trade',
      header: 'Trade',
      sortKey: 'name',
      render: l => (
        <span className="flex flex-col" data-testid="pnl-line-trade">
          <span>{l.trade_name || <span className="text-fg-muted">{`Deleted trade ${l.trade_id.slice(0, 8)}`}</span>}</span>
          {l.counterparty ? <span className="text-[11px] text-fg-muted">{l.counterparty}</span> : null}
        </span>
      ),
      className: 'min-w-[14rem]',
    },
    { key: 'product', header: 'Product', sortKey: 'product_kind', render: l => productLabel(l.product_kind), className: 'whitespace-nowrap' },
    { key: 'book', header: 'Book', sortKey: 'book', render: l => l.book_name ?? '—', className: 'whitespace-nowrap' },
    { key: 'category', header: 'Category', sortKey: 'category', render: l => <LineCategoryChip category={l.category} /> },
    { key: 'status', header: 'Status', sortKey: 'status', render: l => <LineStatusChip status={l.status} /> },
    { key: 'currency', header: 'Ccy', sortKey: 'currency', render: l => l.currency ?? '—' },
    { key: 'npv_a', header: 'NPV A', sortKey: 'npv_a', align: 'right', render: l => <span className="font-mono text-xs">{formatPnl(l.npv_a).replace(/^\+/, '')}</span>, className: 'whitespace-nowrap' },
    { key: 'npv_b', header: 'NPV B', sortKey: 'npv_b', align: 'right', render: l => <span className="font-mono text-xs">{formatPnl(l.npv_b).replace(/^\+/, '')}</span>, className: 'whitespace-nowrap' },
    { key: 'carry', header: 'Carry', sortKey: 'carry', align: 'right', render: l => amount(l.carry), className: 'whitespace-nowrap' },
    { key: 'market', header: 'Market', sortKey: 'market', align: 'right', render: l => amount(l.market), className: 'whitespace-nowrap' },
    {
      key: 'cash',
      header: 'Cash',
      sortKey: 'cash',
      align: 'right',
      render: l => <span title="Cash settled between the dates (received +, paid −), in the carry; blank when the product reports no flows">{amount(l.cash)}</span>,
      className: 'whitespace-nowrap',
    },
    {
      key: 'pnl',
      header: 'P&L',
      sortKey: 'abs_pnl',
      align: 'right',
      render: l => (
        <span className={`font-mono text-xs font-semibold ${(l.pnl ?? 0) < 0 ? 'text-error' : (l.pnl ?? 0) > 0 ? 'text-ok' : ''}`} data-testid="pnl-line-pnl">
          {formatPnl(l.pnl)}
        </span>
      ),
      className: 'whitespace-nowrap',
    },
    {
      key: 'pnl_reporting',
      header: `P&L (${unit})`,
      sortKey: 'pnl_reporting',
      align: 'right',
      render: l =>
        l.fx_missing && l.pnl !== null && l.pnl !== undefined ? (
          <span className="text-xs text-warn" title={`No ${l.currency}/${unit} rate in snapshot B`}>
            no FX rate
          </span>
        ) : (
          amount(l.pnl_reporting)
        ),
      className: 'whitespace-nowrap',
    },
    { key: 'driver', header: 'Driver', render: l => <span className="whitespace-nowrap text-xs">{driverLabel(l.driver, factors)}</span> },
    {
      key: 'error',
      header: 'Reason',
      render: l =>
        l.error ? (
          <span className="block max-w-md text-xs" title={l.error.message} data-testid="pnl-line-reason">
            <span className="block text-fg">
              {plainReason(l.error.code, (l.error as { details?: Array<Record<string, unknown>> | null }).details, null, (l.error as { cause?: ErrorCause }).cause).text}
              {l.error.side ? <span className="text-fg-muted"> ({l.error.side === 'roll' ? 'carry revaluation' : `valuation ${String(l.error.side).toUpperCase()}`})</span> : null}
            </span>
            {technical ? <span className="block truncate font-mono text-fg-muted">{l.error.code}</span> : null}
          </span>
        ) : (
          ''
        ),
    },
  ];

  const go = (href: string | undefined) => {
    if (href) navigate(href);
  };
  const rowActions: EntityRowAction<PnlLine>[] = [
    { label: 'Open trade', onSelect: l => go(tradeHref(l.product_kind, l.trade_id)) },
    { label: 'Open in run A', testId: 'pnl-line-run-a', onSelect: l => go(l.position_a_id ? runResultHref(report.run_a_id, l.trade_id) : undefined) },
    { label: 'Open in run B', testId: 'pnl-line-run-b', onSelect: l => go(l.position_b_id ? runResultHref(report.run_b_id, l.trade_id) : undefined) },
    { label: 'Open in the roll', testId: 'pnl-line-roll', onSelect: l => go(l.npv_roll !== null && l.npv_roll !== undefined ? runResultHref(report.roll_run_id, l.trade_id) : undefined) },
  ];

  return (
    <PagedEntityList<PnlLine>
      title="Lines"
      embedded
      load={load}
      reloadKey={reloadKey}
      getId={l => `${l.seq}`}
      getName={l => l.trade_name ?? l.trade_id}
      columns={columns}
      rowHref={l => tradeHref(l.product_kind, l.trade_id)}
      rowActions={rowActions}
      filters={['book']}
      sortKeys={LINE_SORT_KEYS}
      defaultSort={DEFAULT_SORT}
      searchPlaceholder="Search lines (trade name, counterparty, trade id, error code)  /"
      noun={['line', 'lines']}
      emptyTitle="No lines"
      emptyDescription="No trade matches these filters."
      testId="pnl-lines"
      extraFiltered={!!(status || category || productKind || currency)}
      onClearExtraFilters={() => setParam({ [LINE_STATUS_PARAM]: undefined, [LINE_CATEGORY_PARAM]: undefined, [LINE_PRODUCT_PARAM]: undefined, [LINE_CURRENCY_PARAM]: undefined })}
      extraFilters={
        <>
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            Status
            <select value={status ?? ''} onChange={e => setParam({ [LINE_STATUS_PARAM]: e.target.value || undefined })} className={INPUT} data-testid="filter-line-status">
              <option value="">Any</option>
              <option value="ok">Explained</option>
              <option value="residual">Residual</option>
              <option value="excluded">Excluded</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            Category
            <select value={category ?? ''} onChange={e => setParam({ [LINE_CATEGORY_PARAM]: e.target.value || undefined })} className={INPUT} data-testid="filter-line-category">
              <option value="">Any</option>
              {LINE_CATEGORIES.map(c => (
                <option key={c} value={c}>
                  {c[0].toUpperCase() + c.slice(1)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            Product
            <select value={productKind ?? ''} onChange={e => setParam({ [LINE_PRODUCT_PARAM]: e.target.value || undefined })} className={INPUT} data-testid="filter-line-product">
              <option value="">Any</option>
              {PRODUCTS.map(p => (
                <option key={p.kind} value={p.kind}>
                  {p.plural}
                </option>
              ))}
            </select>
          </label>
          {currencies.length > 1 ? (
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              Currency
              <select value={currency ?? ''} onChange={e => setParam({ [LINE_CURRENCY_PARAM]: e.target.value || undefined })} className={INPUT} data-testid="filter-line-currency">
                <option value="">Any</option>
                {currencies.map(c => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </>
      }
    />
  );
}
