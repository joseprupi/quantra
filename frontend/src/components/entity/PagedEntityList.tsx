import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Button, { buttonClass } from '../ui/Button';
import ErrorBanner from '../ui/ErrorBanner';
import Menu, { type MenuItem } from '../ui/Menu';
import PageShell, { type PageWidth } from '../ui/PageShell';
import RecentlyDeleted, { type DeletedRow } from './RecentlyDeleted';
import type { EntityRowAction } from './EntityListPage';
import { hasFilters, useListUrlState, type ListUrlState } from './useListUrlState';
import { PAGE_SIZES, rangeLabel, type PageSize, type TradeListQuery, type TradeSortKey } from '../../lib/api/tradeList';
import { listBookTree, buildBookTree, flattenBookTree, type BookNode } from '../../lib/api/portfolio';

export interface PagedListColumn<T> {
  key: string;
  header: string;
  render: (row: T) => ReactNode;
  /** Server sort key: makes the column sortable by the API (a trade key, or one of the list's `sortKeys`). */
  sortKey?: TradeSortKey | string;
  align?: 'left' | 'right';
  className?: string;
}

/** One page answered by `load`. */
export interface PagedResult<T> {
  items: T[];
  hasMore: boolean;
  total: number | null;
  totalIsLowerBound: boolean;
  /** False when the server ignores search and filters (an older release). */
  filtersSupported: boolean;
}

/** Which filter controls the toolbar shows (search is always there). */
export type PagedListFilter = 'currency' | 'book' | 'maturity' | 'created';

export interface PagedEntityListProps<T> {
  title: string;
  subtitle?: string;
  /** Reads one page; called again whenever the URL state or `reloadKey` changes. */
  load: (query: TradeListQuery) => Promise<PagedResult<T>>;
  /** Bump to re-read the current page (after a delete, an import…). */
  reloadKey?: unknown;
  getId: (row: T) => string;
  getName: (row: T) => string;
  columns: PagedListColumn<T>[];
  /** Where a row opens; undefined = the row does not open anywhere. */
  rowHref: (row: T) => string | undefined;
  /** Opens a row that has no link (click or Enter), e.g. a drawer. */
  onRowOpen?: (row: T) => void;
  rowActions?: EntityRowAction<T>[];
  filters?: PagedListFilter[];
  searchPlaceholder?: string;
  defaultSort?: { key: TradeSortKey; dir: 'asc' | 'desc' } | null;
  newLabel?: string;
  newTo?: string;
  toolbar?: ReactNode;
  notices?: ReactNode;
  noun: [string, string];
  emptyTitle?: string;
  emptyDescription?: string;
  width?: PageWidth;
  testId?: string;
  /** Sort keys the API takes when they are not the trade list's (run results). */
  sortKeys?: readonly string[];
  /** Inside another page (a tab): no page shell and no title; `toolbar` goes into the filter bar. */
  embedded?: boolean;
  /** False: no search box (the API does not search). */
  search?: boolean;
  /** More filter controls (their state is the caller's, e.g. its own URL parameters). */
  extraFilters?: ReactNode;
  /** True when `extraFilters` narrow the list (counts as filtered; "Clear filters" calls `onClearExtraFilters`). */
  extraFiltered?: boolean;
  onClearExtraFilters?: () => void;
  /** Rows of the page, as last loaded (for a page that needs them, e.g. free copy names). */
  onRows?: (rows: T[]) => void;
  recentlyDeleted?: {
    entityPath: string;
    include?: (row: DeletedRow) => boolean;
    label?: (row: DeletedRow) => string;
    restore?: (row: DeletedRow) => Promise<void>;
    onRestored?: (row: DeletedRow) => void;
  };
}

const TH = 'px-3 py-2.5 text-xs font-semibold uppercase tracking-wide text-fg-muted';
const INPUT = 'rounded-lg border border-line-strong bg-surface-sunken px-2.5 py-1.5 text-sm text-fg focus:border-accent focus:outline-none';
const CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'SEK', 'NOK', 'DKK'];
const SEARCH_DEBOUNCE_MS = 300;

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/**
 * The list page of a large table: the API pages, searches, filters and sorts;
 * the page holds one page of rows. Search, filters, sort, page and page size
 * live in the URL. Keyboard: `/` focuses the search, ↑/↓ move between rows,
 * Enter opens one; `[` and `]` go to the previous and next page.
 */
export default function PagedEntityList<T>({
  title,
  subtitle,
  load,
  reloadKey,
  getId,
  getName,
  columns,
  rowHref,
  onRowOpen,
  rowActions = [],
  filters = [],
  searchPlaceholder,
  defaultSort = null,
  newLabel,
  newTo,
  toolbar,
  notices,
  noun,
  emptyTitle,
  emptyDescription,
  width = 'standard',
  testId,
  onRows,
  recentlyDeleted,
  sortKeys,
  embedded = false,
  search = true,
  extraFilters,
  extraFiltered = false,
  onClearExtraFilters,
}: PagedEntityListProps<T>) {
  const navigate = useNavigate();
  const { state, update, clearFilters } = useListUrlState(defaultSort as ListUrlState['sort'], sortKeys);
  const [result, setResult] = useState<PagedResult<T> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [qText, setQText] = useState(state.q ?? '');
  const searchRef = useRef<HTMLInputElement>(null);
  const tableRef = useRef<HTMLTableSectionElement>(null);
  const seq = useRef(0);
  const onRowsRef = useRef(onRows);
  onRowsRef.current = onRows;

  // The URL wins when it changes from outside (back/forward, a link).
  const lastPushedQ = useRef(state.q ?? '');
  useEffect(() => {
    const urlQ = state.q ?? '';
    if (urlQ !== lastPushedQ.current) {
      lastPushedQ.current = urlQ;
      setQText(urlQ);
    }
  }, [state.q]);

  // Search as you type, debounced.
  useEffect(() => {
    if (qText === (state.q ?? '')) return;
    const timer = setTimeout(() => {
      lastPushedQ.current = qText;
      update({ q: qText || undefined }, { replace: true });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [qText, state.q, update]);

  const query: TradeListQuery = {
    q: state.q,
    currency: state.currency,
    bookId: state.bookId,
    includeSubBooks: state.includeSubBooks,
    maturityFrom: state.maturityFrom,
    maturityTo: state.maturityTo,
    createdFrom: state.createdFrom,
    createdTo: state.createdTo,
    sort: state.sort ?? undefined,
    limit: state.size,
    offset: (state.page - 1) * state.size,
  };
  const queryKey = JSON.stringify(query);

  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    load(JSON.parse(queryKey) as TradeListQuery)
      .then(page => {
        if (mine !== seq.current) return;
        setResult(page);
        setError(null);
        onRowsRef.current?.(page.items);
      })
      .catch(err => {
        if (mine !== seq.current) return;
        setError(err);
        setResult(prev => prev ?? { items: [], hasMore: false, total: 0, totalIsLowerBound: false, filtersSupported: true });
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
  }, [load, queryKey, reloadKey, retryTick]);

  // A page past the end (rows deleted, filters narrowed in another tab): go to the last page.
  useEffect(() => {
    if (!result || loading || result.items.length > 0 || state.page === 1 || result.total === null) return;
    const last = Math.max(1, Math.ceil(result.total / state.size));
    if (last < state.page) update({ page: last }, { replace: true });
  }, [result, loading, state.page, state.size, update]);

  const items = result?.items ?? null;
  const filtered = hasFilters(state) || extraFiltered;
  const lastPage = result?.total != null && !result.totalIsLowerBound ? Math.max(1, Math.ceil(result.total / state.size)) : null;
  const canPrev = state.page > 1;
  const canNext = !!result?.hasMore;

  const goPage = useCallback((page: number) => update({ page }), [update]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTyping(event.target)) return;
      if (event.key === '/') {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (event.key === ']' && canNext) {
        goPage(state.page + 1);
      } else if (event.key === '[' && canPrev) {
        goPage(state.page - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canNext, canPrev, goPage, state.page]);

  const focusRow = (index: number) => {
    const rows = tableRef.current?.querySelectorAll<HTMLTableRowElement>('tr[data-testid="entity-list-row"]');
    if (!rows || rows.length === 0) return;
    rows[Math.max(0, Math.min(rows.length - 1, index))]?.focus();
  };

  const toggleSort = (key: TradeSortKey | string) => {
    const current = state.sort;
    const k = key as TradeSortKey;
    const next: ListUrlState['sort'] = current?.key === k ? { key: k, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key: k, dir: 'asc' };
    update({ sort: next });
  };

  const makeNewButton = (id: string) =>
    newLabel && newTo ? (
      <Link to={newTo} className={buttonClass('primary')} data-testid={id}>
        + {newLabel}
      </Link>
    ) : null;

  const countText =
    result === null
      ? ''
      : result.total !== null
        ? `${result.total.toLocaleString('en-US')}${result.totalIsLowerBound ? '+' : ''} ${result.total === 1 && !result.totalIsLowerBound ? noun[0] : noun[1]}${filtered ? ' match' : ''}`
        : `${noun[1]}`;

  const body = (
    <>
      {embedded ? null : (
        <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold text-fg">{title}</h1>
            {subtitle ? <p className="mt-1 text-sm text-fg-muted">{subtitle}</p> : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {toolbar}
            {makeNewButton('entity-list-new')}
          </div>
        </div>
      )}

      {notices}
      {error ? <ErrorBanner error={error} title={`Could not load ${noun[1]}`} /> : null}
      {error ? (
        <Button className="mb-4" onClick={() => setRetryTick(t => t + 1)}>
          Try again
        </Button>
      ) : null}
      {result && !result.filtersSupported ? (
        <p className="mb-3 rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-warn" role="status" data-testid="paged-list-no-filters">
          This server does not search, filter or count {noun[1]}: the list shows them page by page in saved order.
        </p>
      ) : null}

      <div className="mb-3 flex flex-wrap items-end gap-3" data-testid="paged-list-filters">
        {search ? (
        <label className="flex flex-col text-xs text-fg-muted">
          <span className="sr-only">Search {noun[1]}</span>
          <input
            ref={searchRef}
            type="search"
            value={qText}
            onChange={event => setQText(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                lastPushedQ.current = qText;
                update({ q: qText || undefined });
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                focusRow(0);
              }
            }}
            placeholder={searchPlaceholder ?? `Search ${noun[1]} (name, trade ref, external id, counterparty)  /`}
            aria-label={`Search ${noun[1]}`}
            className={`${INPUT} w-72`}
            data-testid="entity-list-search"
          />
        </label>
        ) : null}
        {filters.includes('currency') ? (
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            Currency
            <select
              value={state.currency ?? ''}
              onChange={e => update({ currency: e.target.value || undefined })}
              className={INPUT}
              data-testid="filter-currency"
            >
              <option value="">Any</option>
              {[...new Set([...CURRENCIES, ...(state.currency ? [state.currency] : [])])].map(c => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {filters.includes('book') ? <BookFilter state={state} update={update} /> : null}
        {filters.includes('maturity') ? (
          <DateRange
            label="Maturity"
            from={state.maturityFrom}
            to={state.maturityTo}
            onChange={(from, to) => update({ maturityFrom: from, maturityTo: to })}
            testId="filter-maturity"
          />
        ) : null}
        {filters.includes('created') ? (
          <DateRange
            label="Created"
            from={state.createdFrom}
            to={state.createdTo}
            onChange={(from, to) => update({ createdFrom: from, createdTo: to })}
            testId="filter-created"
          />
        ) : null}
        {extraFilters}
        {filtered ? (
          <button
            type="button"
            onClick={() => {
              setQText('');
              lastPushedQ.current = '';
              clearFilters();
              onClearExtraFilters?.();
            }}
            className="pb-1.5 text-xs text-accent hover:underline"
            data-testid="filter-clear"
          >
            Clear filters
          </button>
        ) : null}
        <span className="ml-auto pb-1.5 text-xs text-fg-muted" data-testid="entity-list-count" aria-live="polite">
          {countText}
          {loading && result ? ' · loading…' : ''}
        </span>
        {embedded && toolbar ? <span className="flex items-center gap-2 pb-0.5">{toolbar}</span> : null}
      </div>

      <div className="relative overflow-hidden rounded-xl border border-line bg-surface-raised" data-testid={testId} aria-busy={loading}>
        {items === null ? (
          <div className="flex items-center gap-3 p-6 text-sm text-fg-muted" role="status">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent" aria-hidden="true" />
            Loading {noun[1]}…
          </div>
        ) : items.length === 0 && !loading ? (
          <div className="p-10 text-center">
            <p className="text-base font-medium text-fg">{filtered ? `No ${noun[0]} matches` : emptyTitle ?? `No ${noun[1]} yet`}</p>
            <p className="mt-1 text-sm text-fg-muted">{filtered ? 'Clear the search or the filters.' : emptyDescription ?? ''}</p>
            {!filtered && newLabel ? <div className="mt-4 inline-block">{makeNewButton('entity-list-empty-new')}</div> : null}
          </div>
        ) : (
          <div className={`relative overflow-x-auto ${loading ? 'opacity-60' : ''}`}>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line bg-surface-sunken">
                  {columns.map(column => {
                    const active = column.sortKey && state.sort?.key === column.sortKey;
                    return (
                      <th
                        key={column.key}
                        scope="col"
                        className={`${TH} ${column.align === 'right' ? 'text-right' : 'text-left'}`}
                        aria-sort={active ? (state.sort?.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                      >
                        {column.sortKey ? (
                          <button
                            type="button"
                            onClick={() => toggleSort(column.sortKey as TradeSortKey)}
                            className="inline-flex items-center gap-1 uppercase hover:text-fg"
                            data-testid={`sort-${column.sortKey}`}
                          >
                            {column.header}
                            <span aria-hidden="true" className="text-[10px]">
                              {active ? (state.sort?.dir === 'asc' ? '▲' : '▼') : ''}
                            </span>
                          </button>
                        ) : (
                          column.header
                        )}
                      </th>
                    );
                  })}
                  {rowActions.length > 0 ? (
                    <th scope="col" className={`${TH} w-12 text-right`}>
                      <span className="sr-only">Actions</span>
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody ref={tableRef}>
                {items.map((row, rowIndex) => {
                  const href = rowHref(row);
                  const menu: MenuItem[] = rowActions.map(action => ({
                    label: action.label,
                    danger: action.danger,
                    testId: action.testId,
                    onSelect: () => action.onSelect(row),
                  }));
                  return (
                    <tr
                      key={getId(row)}
                      tabIndex={0}
                      className={`${href || onRowOpen ? 'cursor-pointer' : ''} border-b border-line-subtle last:border-0 hover:bg-surface-hover focus:bg-surface-hover focus:outline-none`}
                      onClick={event => {
                        if ((!href && !onRowOpen) || (event.target as HTMLElement).closest('a,button,input,select')) return;
                        if (href) navigate(href);
                        else onRowOpen?.(row);
                      }}
                      onKeyDown={event => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter') {
                          if (href) navigate(href);
                          else onRowOpen?.(row);
                        }
                        else if (event.key === 'ArrowDown') {
                          event.preventDefault();
                          focusRow(rowIndex + 1);
                        } else if (event.key === 'ArrowUp') {
                          event.preventDefault();
                          if (rowIndex === 0) searchRef.current?.focus();
                          else focusRow(rowIndex - 1);
                        }
                      }}
                      data-testid="entity-list-row"
                    >
                      {columns.map((column, index) => (
                        <td
                          key={column.key}
                          className={`px-3 py-2.5 align-top ${column.align === 'right' ? 'text-right tabular-nums' : ''} ${index === 0 ? 'font-medium text-fg' : 'text-fg-secondary'} ${column.className ?? ''}`}
                        >
                          {index === 0 && href ? (
                            <Link to={href} tabIndex={-1} className="hover:text-accent hover:underline">
                              {column.render(row)}
                            </Link>
                          ) : (
                            column.render(row)
                          )}
                        </td>
                      ))}
                      {rowActions.length > 0 ? (
                        <td className="px-3 py-2 text-right">
                          <Menu
                            label="⋯"
                            ariaLabel={`Actions for ${getName(row)}`}
                            items={menu}
                            triggerClassName="rounded-md px-2 py-0.5 text-base text-fg-muted hover:bg-surface-hover hover:text-fg"
                          />
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <nav className="mt-3 flex flex-wrap items-center gap-3 text-xs text-fg-muted" aria-label="Pages" data-testid="paged-list-pager">
        <span data-testid="paged-list-range">
          {result ? rangeLabel((state.page - 1) * state.size, result.items.length, result.total, result.totalIsLowerBound) : ''}
        </span>
        <span className="ml-auto flex items-center gap-2">
          <label className="flex items-center gap-1">
            Rows
            <select
              value={state.size}
              onChange={e => update({ size: Number(e.target.value) as PageSize })}
              className={`${INPUT} py-1 text-xs`}
              aria-label="Rows per page"
              data-testid="paged-list-size"
            >
              {PAGE_SIZES.map(s => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <Button onClick={() => goPage(1)} disabled={!canPrev} aria-label="First page" data-testid="paged-list-first">
            «
          </Button>
          <Button onClick={() => goPage(state.page - 1)} disabled={!canPrev} aria-label="Previous page" data-testid="paged-list-prev">
            ‹ Prev
          </Button>
          <span data-testid="paged-list-page">
            Page {state.page.toLocaleString('en-US')}
            {lastPage !== null ? ` of ${lastPage.toLocaleString('en-US')}` : ''}
          </span>
          <Button onClick={() => goPage(state.page + 1)} disabled={!canNext} aria-label="Next page" data-testid="paged-list-next">
            Next ›
          </Button>
          {lastPage !== null ? (
            <Button onClick={() => goPage(lastPage)} disabled={!canNext} aria-label="Last page" data-testid="paged-list-last">
              »
            </Button>
          ) : null}
        </span>
      </nav>

      {recentlyDeleted ? (
        <RecentlyDeleted
          entityPath={recentlyDeleted.entityPath}
          plural={noun[1]}
          include={recentlyDeleted.include}
          label={recentlyDeleted.label}
          restore={recentlyDeleted.restore}
          onRestored={recentlyDeleted.onRestored}
          refreshKey={reloadKey}
        />
      ) : null}
    </>
  );

  if (embedded) return <div data-testid={testId ? `${testId}-embedded` : undefined}>{body}</div>;
  return (
    <PageShell title={title} width={width}>
      {body}
    </PageShell>
  );
}

function DateRange({
  label,
  from,
  to,
  onChange,
  testId,
}: {
  label: string;
  from?: string;
  to?: string;
  onChange: (from?: string, to?: string) => void;
  testId: string;
}) {
  return (
    <fieldset className="flex flex-col gap-1 text-xs text-fg-muted" data-testid={testId}>
      <legend className="mb-1">{label}</legend>
      <span className="flex items-center gap-1">
        <input
          type="date"
          value={from ?? ''}
          onChange={e => onChange(e.target.value || undefined, to)}
          aria-label={`${label} from`}
          className={INPUT}
          data-testid={`${testId}-from`}
        />
        <span aria-hidden="true">–</span>
        <input
          type="date"
          value={to ?? ''}
          onChange={e => onChange(from, e.target.value || undefined)}
          aria-label={`${label} to`}
          className={INPUT}
          data-testid={`${testId}-to`}
        />
      </span>
    </fieldset>
  );
}

let bookCache: Promise<BookNode[]> | null = null;

/** The book tree for the book filter (small reference data; read once per page load). */
function loadBooks(): Promise<BookNode[]> {
  if (!bookCache) {
    bookCache = listBookTree()
      .then(res => (res.ok ? flattenBookTree(buildBookTree(res.data)) : []))
      .catch(() => []);
    void bookCache.then(nodes => {
      if (nodes.length === 0) bookCache = null;
    });
  }
  return bookCache;
}

/** TEST-ONLY. */
export function __resetBookFilterCacheForTests(): void {
  bookCache = null;
}

function BookFilter({ state, update }: { state: ListUrlState; update: (c: Partial<ListUrlState>) => void }) {
  const [books, setBooks] = useState<BookNode[] | null>(null);
  useEffect(() => {
    let live = true;
    void loadBooks().then(nodes => live && setBooks(nodes));
    return () => {
      live = false;
    };
  }, []);
  const selected = books?.find(b => b.book.id === state.bookId);
  return (
    <span className="flex items-end gap-2">
      <label className="flex flex-col gap-1 text-xs text-fg-muted">
        Book
        <select
          value={state.bookId ?? ''}
          onChange={e => update({ bookId: e.target.value || undefined })}
          className={`${INPUT} max-w-[16rem]`}
          data-testid="filter-book"
        >
          <option value="">Any</option>
          {state.bookId && books && !selected ? <option value={state.bookId}>(this book)</option> : null}
          {(books ?? []).map(n => (
            <option key={n.book.id} value={n.book.id}>
              {`${' '.repeat(n.depth * 2)}${n.book.name}`}
            </option>
          ))}
        </select>
      </label>
      {state.bookId && (selected?.children.length ?? 0) > 0 ? (
        <label className="flex items-center gap-1 pb-1.5 text-xs text-fg-muted">
          <input
            type="checkbox"
            checked={!!state.includeSubBooks}
            onChange={e => update({ includeSubBooks: e.target.checked })}
            data-testid="filter-sub-books"
          />
          Sub-books
        </label>
      ) : null}
    </span>
  );
}
