// Portfolio → Books: the book tree (desk → book → sub-book) with each book's
// reporting currency and position counts. Expand/collapse per book or all at
// once; a search shows matching books with their parents. A row opens the
// book editor (fields, History, positions); the row menu adds a sub-book or
// deletes the book (with the cascade choice when it is not empty).
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useDeletedNotice } from '../../components/entity';
import RecentlyDeleted from '../../components/entity/RecentlyDeleted';
import Button, { buttonClass } from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Menu from '../../components/ui/Menu';
import PageShell from '../../components/ui/PageShell';
import { unwrapResult } from '../../lib/api/apiError';
import { BOOKS_PATH, books, flattenBookTree, type BookNode } from '../../lib/api/portfolio';
import { formatTimestamp } from '../../lib/time';
import BookDeleteDialog, { type BookDeleteTarget } from './BookDeleteDialog';
import ValueBookDialog, { type ValueBookTarget } from './ValueBookDialog';
import SensitivitiesDialog, { type SensitivityTarget } from './SensitivitiesDialog';
import { useBookTree } from './useBookTree';

const TH = 'px-3 py-2.5 text-xs font-semibold uppercase tracking-wide text-fg-muted';

export function deleteTargetOf(node: BookNode): BookDeleteTarget {
  const below = flattenBookTree(node.children);
  return {
    id: node.book.id,
    name: node.book.name,
    positions: node.positions,
    subBooks: below.length,
    subPositions: below.reduce((s, n) => s + n.positions, 0),
  };
}

/** Rows to show: expanded branches, or every match of the search with its parents. */
export function visibleRows(nodes: BookNode[], expanded: Set<string>, query: string): BookNode[] {
  const q = query.trim().toLowerCase();
  if (q) {
    const out: BookNode[] = [];
    const visit = (n: BookNode): boolean => {
      const start = out.length;
      out.push(n);
      const self = `${n.book.name} ${n.book.currency} ${n.book.description ?? ''}`.toLowerCase().includes(q);
      let child = false;
      for (const c of n.children) child = visit(c) || child;
      if (!self && !child) out.splice(start);
      return self || child;
    };
    nodes.forEach(visit);
    return out;
  }
  const out: BookNode[] = [];
  const walk = (n: BookNode) => {
    out.push(n);
    if (expanded.has(n.book.id)) n.children.forEach(walk);
  };
  nodes.forEach(walk);
  return out;
}

export default function BooksPage() {
  const navigate = useNavigate();
  const { nodes, error, reload } = useBookTree();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [deleting, setDeleting] = useState<BookDeleteTarget | null>(null);
  const [valuing, setValuing] = useState<ValueBookTarget | null>(null);
  const [sensing, setSensing] = useState<SensitivityTarget | null>(null);
  const [deletedTick, setDeletedTick] = useState(0);
  const deleted = useDeletedNotice(
    async id => {
      unwrapResult(await books.restore(id));
    },
    () => void reload(),
  );

  const all = useMemo(() => flattenBookTree(nodes ?? []), [nodes]);
  const expanded = useMemo(() => new Set(all.filter(n => !collapsed.has(n.book.id)).map(n => n.book.id)), [all, collapsed]);
  const rows = useMemo(() => visibleRows(nodes ?? [], expanded, query), [nodes, expanded, query]);
  const toggle = (id: string) =>
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <PageShell title="Books">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold text-fg">Books</h1>
          <p className="mt-1 text-sm text-fg-muted">Books hold positions in saved trades. Books nest: desk, book, sub-book.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/portfolio/runs" className={buttonClass('secondary')} data-testid="books-runs-link">
            Runs
          </Link>
          <Button onClick={() => setCollapsed(new Set())} disabled={!all.length}>
            Expand all
          </Button>
          <Button onClick={() => setCollapsed(new Set(all.filter(n => n.children.length).map(n => n.book.id)))} disabled={!all.length}>
            Collapse all
          </Button>
          <Link to="/portfolio/books/new" className={buttonClass('primary')} data-testid="entity-list-new">
            + New book
          </Link>
        </div>
      </div>

      {deleted.notice}
      {error ? <ErrorBanner error={error} title="Could not load books" /> : null}
      {error ? (
        <Button className="mb-4" onClick={() => void reload()}>
          Try again
        </Button>
      ) : null}

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input
          type="search"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search books"
          aria-label="Search books"
          className="w-full max-w-xs rounded-lg border border-line-strong bg-surface-sunken px-3 py-1.5 text-sm text-fg focus:border-accent focus:outline-none"
          data-testid="entity-list-search"
        />
        <span className="ml-auto text-xs text-fg-muted" data-testid="entity-list-count">
          {nodes === null ? '' : `${all.length} ${all.length === 1 ? 'book' : 'books'}`}
        </span>
      </div>

      <div className="overflow-hidden rounded-xl border border-line bg-surface-raised" data-testid="book-tree">
        {nodes === null ? (
          <div className="flex items-center gap-3 p-6 text-sm text-fg-muted" role="status">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent" aria-hidden="true" />
            Loading books…
          </div>
        ) : rows.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-base font-medium text-fg">{all.length === 0 ? 'No books yet' : 'No book matches'}</p>
            <p className="mt-1 text-sm text-fg-muted">
              {all.length === 0 ? 'Create a book, then add positions from your saved trades.' : 'Clear the search.'}
            </p>
            {all.length === 0 ? (
              <Link to="/portfolio/books/new" className={`${buttonClass('primary')} mt-4`} data-testid="entity-list-empty-new">
                + New book
              </Link>
            ) : null}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm" role="treegrid" aria-label="Books">
              <thead>
                <tr className="border-b border-line bg-surface-sunken">
                  <th scope="col" className={`${TH} text-left`}>Name</th>
                  <th scope="col" className={`${TH} text-left`}>Currency</th>
                  <th scope="col" className={`${TH} text-right`}>Positions</th>
                  <th scope="col" className={`${TH} text-right`}>Incl. sub-books</th>
                  <th scope="col" className={`${TH} text-left`}>Description</th>
                  <th scope="col" className={`${TH} text-left`}>Updated</th>
                  <th scope="col" className={`${TH} w-12 text-right`}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map(node => {
                  const b = node.book;
                  const href = `/portfolio/books/${b.id}`;
                  const open = expanded.has(b.id) || query.trim() !== '';
                  return (
                    <tr
                      key={b.id}
                      aria-level={node.depth + 1}
                      aria-expanded={node.children.length ? open : undefined}
                      className="cursor-pointer border-b border-line-subtle last:border-0 hover:bg-surface-hover"
                      onClick={e => {
                        if ((e.target as HTMLElement).closest('a,button,input,select')) return;
                        navigate(href);
                      }}
                      data-testid="book-row"
                      data-book-name={b.name}
                    >
                      <td className="min-w-[18rem] px-3 py-2.5 font-medium text-fg">
                        <div className="flex items-center gap-1" style={{ paddingLeft: `${node.depth * 1.25}rem` }}>
                          {node.children.length ? (
                            <button
                              type="button"
                              onClick={() => toggle(b.id)}
                              disabled={query.trim() !== ''}
                              aria-label={`${open ? 'Collapse' : 'Expand'} ${b.name}`}
                              className="w-5 text-xs text-fg-muted hover:text-fg disabled:opacity-40"
                              data-testid="book-toggle"
                            >
                              {open ? '▾' : '▸'}
                            </button>
                          ) : (
                            <span className="inline-block w-5" aria-hidden="true" />
                          )}
                          <Link to={href} className="hover:text-accent hover:underline">
                            {b.name}
                          </Link>
                          {node.children.length ? (
                            <span className="ml-2 whitespace-nowrap text-xs font-normal text-fg-muted">
                              {node.children.length} {node.children.length === 1 ? 'sub-book' : 'sub-books'}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-fg-secondary">{b.currency}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-fg-secondary" data-testid="book-positions">
                        {node.positions.toLocaleString()}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-fg-secondary" data-testid="book-total-positions">
                        {node.totalPositions.toLocaleString()}
                      </td>
                      <td className="max-w-xs truncate px-3 py-2.5 text-fg-secondary" title={b.description ?? undefined}>
                        {b.description || '—'}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-xs text-fg-secondary">{formatTimestamp(b.updated_at)}</td>
                      <td className="px-3 py-2 text-right">
                        <Menu
                          label="⋯"
                          ariaLabel={`Actions for ${b.name}`}
                          triggerClassName="rounded-md px-2 py-0.5 text-base text-fg-muted hover:bg-surface-hover hover:text-fg"
                          items={[
                            { label: 'Open', onSelect: () => navigate(href) },
                            {
                              label: 'Value book…',
                              testId: 'book-row-value',
                              onSelect: () => setValuing({ id: b.id, name: b.name, positions: node.totalPositions, hasSubBooks: node.children.length > 0 }),
                            },
                            {
                              label: 'Sensitivities…',
                              testId: 'book-row-sensitivities',
                              onSelect: () => setSensing({ id: b.id, name: b.name, positions: node.totalPositions }),
                            },
                            { label: 'Runs', onSelect: () => navigate(`/portfolio/runs?book=${encodeURIComponent(b.id)}`) },
                            { label: 'New sub-book', onSelect: () => navigate(`/portfolio/books/new?parent=${encodeURIComponent(b.id)}`) },
                            { label: 'Delete…', danger: true, testId: 'book-row-delete', onSelect: () => setDeleting(deleteTargetOf(node)) },
                          ]}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <RecentlyDeleted entityPath={BOOKS_PATH} plural="books" onRestored={() => void reload()} refreshKey={deletedTick} />

      {valuing ? <ValueBookDialog book={valuing} onClose={() => setValuing(null)} /> : null}
      {sensing ? <SensitivitiesDialog book={sensing} onClose={() => setSensing(null)} /> : null}

      {deleting ? (
        <BookDeleteDialog
          target={deleting}
          onCancel={() => setDeleting(null)}
          onDeleted={() => {
            deleted.show({ id: deleting.id, name: deleting.name, thing: 'book' });
            setDeleting(null);
            setDeletedTick(t => t + 1);
            void reload();
          }}
        />
      ) : null}
    </PageShell>
  );
}
