import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Button, { buttonClass } from '../ui/Button';
import ErrorBanner from '../ui/ErrorBanner';
import Menu, { type MenuItem } from '../ui/Menu';
import PageShell, { type PageWidth } from '../ui/PageShell';
import RecentlyDeleted, { type DeletedRow } from './RecentlyDeleted';

export interface EntityListColumn<T> {
  key: string;
  header: string;
  render: (row: T) => ReactNode;
  /** Makes the column sortable. */
  sortValue?: (row: T) => string | number | null | undefined;
  align?: 'left' | 'right';
  className?: string;
}

export interface EntityRowAction<T> {
  label: string;
  onSelect: (row: T) => void;
  danger?: boolean;
  testId?: string;
}

export interface EntityListPageProps<T> {
  /** Page title, plural, sentence case ("Yield curves"). */
  title: string;
  subtitle?: string;
  /** Rows; `null` while loading. */
  items: T[] | null;
  /** Load error (any error shape). */
  error?: unknown;
  onRetry?: () => void;
  getId: (row: T) => string;
  getName: (row: T) => string;
  columns: EntityListColumn<T>[];
  /** Text the search box matches (default: the name). */
  searchText?: (row: T) => string;
  searchPlaceholder?: string;
  /** Extra filter controls next to the search box. */
  filters?: ReactNode;
  /** Extra filter applied after search. */
  filter?: (row: T) => boolean;
  /** Where a row click goes. */
  rowHref: (row: T) => string;
  rowActions?: EntityRowAction<T>[];
  /** "New yield curve" button target (route) or handler. */
  newLabel?: string;
  newTo?: string;
  onNew?: () => void;
  /** More toolbar buttons (Import, Export all…), placed before New. */
  toolbar?: ReactNode;
  /** Notices above the table (the Restore notice, import results…). */
  notices?: ReactNode;
  /** Singular / plural noun for the count ("curve" / "curves"). */
  noun: [string, string];
  emptyTitle?: string;
  emptyDescription?: string;
  defaultSort?: { key: string; dir: 'asc' | 'desc' };
  width?: PageWidth;
  testId?: string;
  /** "Recently deleted" section with Restore, read from the API (`?deleted=only`). */
  recentlyDeleted?: {
    entityPath: string;
    include?: (row: DeletedRow) => boolean;
    label?: (row: DeletedRow) => string;
    restore?: (row: DeletedRow) => Promise<void>;
    onRestored?: (row: DeletedRow) => void;
    refreshKey?: unknown;
  };
}

const TH = 'px-3 py-2.5 text-xs font-semibold uppercase tracking-wide text-fg-muted';

function compare(a: string | number | null | undefined, b: string | number | null | undefined): number {
  if (a === b) return 0;
  if (a === null || a === undefined || a === '') return 1;
  if (b === null || b === undefined || b === '') return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * The list page shared by every entity: title and purpose, a toolbar
 * (search, filters, count, Import/Export, New), one table with sortable
 * columns, row click to open, a per-row actions menu, and loading / empty /
 * error states.
 */
export default function EntityListPage<T>({
  title,
  subtitle,
  items,
  error,
  onRetry,
  getId,
  getName,
  columns,
  searchText,
  searchPlaceholder,
  filters,
  filter,
  rowHref,
  rowActions = [],
  newLabel,
  newTo,
  onNew,
  toolbar,
  notices,
  noun,
  emptyTitle,
  emptyDescription,
  defaultSort,
  width = 'standard',
  testId,
  recentlyDeleted,
}: EntityListPageProps<T>) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState(defaultSort ?? { key: columns[0]?.key ?? '', dir: 'asc' as const });

  const shown = useMemo(() => {
    if (!items) return [];
    const q = query.trim().toLowerCase();
    const matched = items.filter(row => {
      if (filter && !filter(row)) return false;
      if (!q) return true;
      return (searchText ? searchText(row) : getName(row)).toLowerCase().includes(q);
    });
    const column = columns.find(c => c.key === sort.key);
    if (column?.sortValue) {
      const sv = column.sortValue;
      matched.sort((a, b) => (sort.dir === 'asc' ? 1 : -1) * compare(sv(a), sv(b)));
    }
    return matched;
  }, [items, query, filter, searchText, getName, columns, sort]);

  const toggleSort = (key: string) =>
    setSort(previous => (previous.key === key ? { key, dir: previous.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));

  const count = shown.length;
  const total = items?.length ?? 0;
  const makeNewButton = (testId: string) =>
    newLabel ? (
      newTo ? (
        <Link to={newTo} className={buttonClass('primary')} data-testid={testId}>
          + {newLabel}
        </Link>
      ) : (
        <Button variant="primary" onClick={onNew} data-testid={testId}>
          + {newLabel}
        </Button>
      )
    ) : null;
  const newButton = makeNewButton('entity-list-new');

  return (
    <PageShell title={title} width={width}>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold text-fg">{title}</h1>
          {subtitle ? <p className="mt-1 text-sm text-fg-muted">{subtitle}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {toolbar}
          {newButton}
        </div>
      </div>

      {notices}
      {error ? (
        <ErrorBanner error={error} title={`Could not load ${noun[1]}`} />
      ) : null}
      {error && onRetry ? (
        <Button className="mb-4" onClick={onRetry}>
          Try again
        </Button>
      ) : null}

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input
          type="search"
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder={searchPlaceholder ?? `Search ${noun[1]}`}
          aria-label={`Search ${noun[1]}`}
          className="w-full max-w-xs rounded-lg border border-line-strong bg-surface-sunken px-3 py-1.5 text-sm text-fg focus:border-accent focus:outline-none"
          data-testid="entity-list-search"
        />
        {filters}
        <span className="ml-auto text-xs text-fg-muted" data-testid="entity-list-count">
          {items === null ? '' : count === total ? `${total} ${total === 1 ? noun[0] : noun[1]}` : `${count} of ${total} ${noun[1]}`}
        </span>
      </div>

      <div className="relative overflow-hidden rounded-xl border border-line bg-surface-raised" data-testid={testId}>
        {items === null ? (
          <div className="flex items-center gap-3 p-6 text-sm text-fg-muted" role="status">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent" aria-hidden="true" />
            Loading {noun[1]}…
          </div>
        ) : count === 0 ? (
          <div className="p-10 text-center">
            <p className="text-base font-medium text-fg">{total === 0 ? emptyTitle ?? `No ${noun[1]} yet` : `No ${noun[0]} matches`}</p>
            <p className="mt-1 text-sm text-fg-muted">
              {total === 0 ? emptyDescription ?? '' : 'Clear the search or the filters.'}
            </p>
            {total === 0 && newLabel ? <div className="mt-4 inline-block">{makeNewButton('entity-list-empty-new')}</div> : null}
          </div>
        ) : (
          <div className="relative overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line bg-surface-sunken">
                  {columns.map(column => (
                    <th
                      key={column.key}
                      scope="col"
                      className={`${TH} ${column.align === 'right' ? 'text-right' : 'text-left'}`}
                      aria-sort={sort.key === column.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                    >
                      {column.sortValue ? (
                        <button type="button" onClick={() => toggleSort(column.key)} className="inline-flex items-center gap-1 uppercase hover:text-fg">
                          {column.header}
                          <span aria-hidden="true" className="text-[10px]">
                            {sort.key === column.key ? (sort.dir === 'asc' ? '▲' : '▼') : ''}
                          </span>
                        </button>
                      ) : (
                        column.header
                      )}
                    </th>
                  ))}
                  {rowActions.length > 0 ? (
                    <th scope="col" className={`${TH} w-12 text-right`}>
                      <span className="sr-only">Actions</span>
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {shown.map(row => {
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
                      className="cursor-pointer border-b border-line-subtle last:border-0 hover:bg-surface-hover"
                      onClick={event => {
                        if ((event.target as HTMLElement).closest('a,button,input,select')) return;
                        navigate(href);
                      }}
                      data-testid="entity-list-row"
                    >
                      {columns.map((column, index) => (
                        <td
                          key={column.key}
                          className={`px-3 py-2.5 align-top ${column.align === 'right' ? 'text-right tabular-nums' : ''} ${index === 0 ? 'font-medium text-fg' : 'text-fg-secondary'} ${column.className ?? ''}`}
                        >
                          {index === 0 ? (
                            <Link to={href} className="hover:text-accent hover:underline">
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
      {recentlyDeleted ? (
        <RecentlyDeleted
          entityPath={recentlyDeleted.entityPath}
          plural={noun[1]}
          include={recentlyDeleted.include}
          label={recentlyDeleted.label}
          restore={recentlyDeleted.restore}
          onRestored={recentlyDeleted.onRestored}
          refreshKey={recentlyDeleted.refreshKey ?? items}
        />
      ) : null}
    </PageShell>
  );
}
