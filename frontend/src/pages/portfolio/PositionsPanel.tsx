// Positions of one saved book, one page at a time from the API (search by
// trade name, trade ref, counterparty or external id; product and currency
// filters, sub-books, sort, total count): product, trade (link to its page),
// the trade's one-line description, currency, maturity, quantity (edited
// inline: Enter or leaving the field saves it), external id. Add trades from the "pick
// trades" dialog (a server-side search); tick rows to remove them together.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../components/ui/Button';
import { Card } from '../../components/ui/Field';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Notice from '../../components/ui/Notice';
import { useConfirmDialog } from '../../components/ui/ConfirmDialog';
import { unwrapResult } from '../../lib/api/apiError';
import { inputClass } from '../../components/ui/Field';
import {
  addBookPositions,
  patchPosition,
  removeBookPositions,
  type PositionBody,
  type PositionResponse,
  type ProductKind,
} from '../../lib/api/portfolio';
import { PRODUCTS, productLabel, tradeHref, type FindTradesQuery, type FoundTrades } from '../../lib/portfolio/products';
import { PAGE_SIZES, listPositionsPage, rangeLabel, type PageSize, type PositionSortKey, type PositionsPage } from '../../lib/api/tradeList';
import PickTradesDialog from './PickTradesDialog';

const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';

export interface PositionsPanelProps {
  bookId: string;
  /** Book name (marks search results already held in this book). */
  bookName?: string;
  /** Called after positions are added or removed (counts in the tree). */
  onChanged?: () => void;
  /** Test seam for the pick dialog's trade search. */
  findTrades?: (query: FindTradesQuery) => Promise<FoundTrades>;
}

const CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD'];

/** Sort choices of the positions table (server keys; `-` = descending). */
const SORTS: Array<{ value: string; label: string }> = [
  { value: 'created_at', label: 'Added (oldest first)' },
  { value: '-created_at', label: 'Added (newest first)' },
  { value: 'name', label: 'Trade name' },
  { value: 'maturity', label: 'Maturity' },
  { value: '-notional', label: 'Notional (largest)' },
  { value: 'trade_ref', label: 'Trade ref' },
  { value: 'product_kind', label: 'Product' },
];

function parseSort(value: string): { key: PositionSortKey; dir: 'asc' | 'desc' } {
  return value.startsWith('-') ? { key: value.slice(1) as PositionSortKey, dir: 'desc' } : { key: value as PositionSortKey, dir: 'asc' };
}

function QuantityCell({ position, onSaved }: { position: PositionResponse; onSaved: (p: PositionResponse) => void }) {
  const [text, setText] = useState(String(position.quantity));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setText(String(position.quantity)), [position.quantity]);

  const commit = async () => {
    const value = Number(text.trim());
    if (text.trim() === '' || !Number.isFinite(value)) {
      setError('Enter a number');
      return;
    }
    if (value === position.quantity) {
      setError(null);
      return;
    }
    setBusy(true);
    try {
      const saved = unwrapResult(await patchPosition(position.id, { quantity: value }));
      setError(null);
      onSaved({ ...position, ...saved, quantity: saved?.quantity ?? value });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-end">
      <input
        type="text"
        inputMode="decimal"
        value={text}
        disabled={busy}
        onChange={e => setText(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={e => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') {
            setText(String(position.quantity));
            setError(null);
          }
        }}
        aria-label="Quantity"
        aria-invalid={error ? true : undefined}
        className="w-24 rounded-md border border-line-strong bg-surface-sunken px-2 py-1 text-right text-xs tabular-nums text-fg focus:border-accent focus:outline-none"
        data-testid="position-quantity"
      />
      {error ? (
        <span className="mt-0.5 text-[11px] text-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

export default function PositionsPanel({ bookId, bookName, onChanged, findTrades }: PositionsPanelProps) {
  const [page, setPage] = useState<PositionsPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [picking, setPicking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [qText, setQText] = useState('');
  const [q, setQ] = useState('');
  const [currency, setCurrency] = useState('');
  const [kind, setKind] = useState<ProductKind | ''>('');
  const [sort, setSort] = useState('created_at');
  const [subBooks, setSubBooks] = useState(false);
  const [size, setSize] = useState<PageSize>(PAGE_SIZES[0]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const { confirm, dialog } = useConfirmDialog();

  useEffect(() => {
    const t = setTimeout(() => {
      setQ(qText.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(t);
  }, [qText]);

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const res = unwrapResult(
        await listPositionsPage(bookId, {
          q,
          currency: currency || undefined,
          productKind: kind || undefined,
          includeSubBooks: subBooks,
          sort: parseSort(sort),
          limit: size,
          offset,
        }),
      );
      if (mine !== seq.current) return;
      setPage(res);
      setError(null);
    } catch (err) {
      if (mine !== seq.current) return;
      setError(err);
      setPage(prev => prev ?? { items: [], limit: size, offset, hasMore: false, total: 0, totalIsLowerBound: false, filtersSupported: true });
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [bookId, q, currency, kind, subBooks, sort, size, offset]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const positions = page?.items ?? null;
  // Held trades known here (this page); the dialog also reads the book names of each search row.
  const existing = useMemo(() => new Set((positions ?? []).map(p => `${p.product_kind}:${p.trade_id}`)), [positions]);
  const allSelected = !!positions?.length && positions.every(p => selected.has(p.id));
  const filtered = !!(q || currency || kind);

  const removeSelected = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    const ok = await confirm({
      title: `Remove ${ids.length} ${ids.length === 1 ? 'position' : 'positions'}?`,
      message: 'The positions leave this book. The trades themselves are not deleted.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    // One call, one transaction: either every ticked position leaves the book or none does.
    const res = await removeBookPositions(bookId, ids);
    setSelected(new Set());
    if (res.ok) {
      const n = res.data?.removed ?? ids.length;
      setError(null);
      setNotice(`Removed ${n} ${n === 1 ? 'position' : 'positions'}.`);
    } else {
      setError(res);
    }
    await reload();
    onChanged?.();
  };

  const add = async (body: PositionBody[]) => {
    unwrapResult(await addBookPositions(bookId, body));
    setPicking(false);
    setNotice(`Added ${body.length} ${body.length === 1 ? 'position' : 'positions'}.`);
    await reload();
    onChanged?.();
    return true;
  };

  const total = page?.total ?? null;

  return (
    <Card
      title="Positions"
      description="Trades held in this book with a signed quantity. A trade sits once per book."
      actions={
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void removeSelected()} disabled={selected.size === 0} variant={selected.size ? 'danger' : 'secondary'} data-testid="positions-remove">
            Remove selected{selected.size ? ` (${selected.size})` : ''}
          </Button>
          <Button variant="primary" onClick={() => setPicking(true)} data-testid="positions-add">
            Add trades…
          </Button>
        </div>
      }
    >
      {notice ? <Notice onDismiss={() => setNotice(null)}>{notice}</Notice> : null}
      {error ? <ErrorBanner error={error} title="Positions" onDismiss={() => setError(null)} /> : null}
      <div className="mb-3 grid gap-2 sm:grid-cols-[1fr_11rem_8rem_11rem]">
        <input
          type="search"
          value={qText}
          onChange={e => setQText(e.target.value)}
          placeholder="Search positions (trade, trade ref, counterparty, external id)"
          aria-label="Search positions"
          className={inputClass}
          data-testid="positions-search"
        />
        <select
          value={kind}
          onChange={e => {
            setKind(e.target.value as ProductKind | '');
            setOffset(0);
          }}
          className={inputClass}
          aria-label="Product"
          data-testid="positions-kind"
        >
          <option value="">All products</option>
          {PRODUCTS.map(p => (
            <option key={p.kind} value={p.kind}>
              {p.plural}
            </option>
          ))}
        </select>
        <select
          value={currency}
          onChange={e => {
            setCurrency(e.target.value);
            setOffset(0);
          }}
          className={inputClass}
          aria-label="Currency"
          data-testid="positions-currency"
        >
          <option value="">Any currency</option>
          {CURRENCIES.map(c => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <select
          value={sort}
          onChange={e => {
            setSort(e.target.value);
            setOffset(0);
          }}
          className={inputClass}
          aria-label="Sort positions"
          data-testid="positions-sort"
        >
          {SORTS.map(o => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      <label className="mb-2 flex items-center gap-2 text-xs text-fg-secondary">
        <input
          type="checkbox"
          checked={subBooks}
          onChange={e => {
            setSubBooks(e.target.checked);
            setOffset(0);
          }}
          data-testid="positions-sub-books"
        />
        Include the positions of the books below this one
      </label>
      {page && !page.filtersSupported && filtered ? (
        <p className="mb-2 text-xs text-warn" role="status">
          This server does not filter positions: every position of the book is listed.
        </p>
      ) : null}
      {positions === null ? (
        <p className="text-sm text-fg-muted" role="status">
          Loading positions…
        </p>
      ) : positions.length === 0 ? (
        <p className="py-4 text-center text-sm text-fg-muted" data-testid="positions-empty">
          {filtered ? 'No position matches.' : 'No positions yet. Add trades from your saved products.'}
        </p>
      ) : (
        <div className={`overflow-x-auto rounded-lg border border-line ${loading ? 'opacity-60' : ''}`}>
          <table className="w-full text-sm" data-testid="positions-table">
            <thead>
              <tr className="border-b border-line bg-surface-sunken">
                <th scope="col" className={`${TH} w-8`}>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(positions.map(p => p.id)))}
                    aria-label="Select every position on this page"
                  />
                </th>
                <th scope="col" className={`${TH} text-left`}>Product</th>
                <th scope="col" className={`${TH} text-left`}>Trade</th>
                <th scope="col" className={`${TH} text-left`}>Description</th>
                <th scope="col" className={`${TH} text-left`}>Ccy</th>
                <th scope="col" className={`${TH} text-left`}>Maturity</th>
                <th scope="col" className={`${TH} text-right`}>Quantity</th>
                <th scope="col" className={`${TH} text-left`}>External id</th>
              </tr>
            </thead>
            <tbody>
              {positions.map(p => {
                const summary = p.trade ?? null;
                const name = summary?.display_name ?? p.trade_name;
                const href = name ? tradeHref(p.product_kind, p.trade_id) : undefined;
                return (
                  <tr key={p.id} className="border-b border-line-subtle last:border-0" data-testid="position-row">
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        checked={selected.has(p.id)}
                        onChange={() =>
                          setSelected(prev => {
                            const next = new Set(prev);
                            if (next.has(p.id)) next.delete(p.id);
                            else next.add(p.id);
                            return next;
                          })
                        }
                        aria-label={`Select ${name ?? p.trade_id}`}
                      />
                    </td>
                    <td className="px-3 py-2 text-fg-secondary">{productLabel(p.product_kind)}</td>
                    <td className="px-3 py-2 text-fg" data-testid="position-trade">
                      {name && href ? (
                        <Link to={href} className="hover:text-accent hover:underline">
                          {name}
                        </Link>
                      ) : name ? (
                        name
                      ) : (
                        <span className="text-fg-muted" title={p.trade_id}>
                          Deleted trade {p.trade_id.slice(0, 8)}…
                        </span>
                      )}
                      {summary?.trade_ref ? <span className="ml-2 text-xs text-fg-muted">{summary.trade_ref}</span> : null}
                      {p.note ? <span className="ml-2 text-xs text-fg-muted">{p.note}</span> : null}
                    </td>
                    <td className="px-3 py-2 text-fg-secondary" data-testid="position-summary">
                      {summary?.summary_line ?? '—'}
                    </td>
                    <td className="px-3 py-2 text-fg-secondary">{summary?.currency ?? '—'}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-fg-secondary">{summary?.maturity ?? '—'}</td>
                    <td className="px-3 py-2 text-right">
                      <QuantityCell
                        position={p}
                        onSaved={saved => setPage(prev => (prev ? { ...prev, items: prev.items.map(x => (x.id === saved.id ? saved : x)) } : prev))}
                      />
                    </td>
                    <td className="px-3 py-2 text-fg-secondary">{p.external_id || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {page && (page.offset > 0 || page.hasMore) ? (
        <nav className="mt-2 flex flex-wrap items-center gap-2 text-xs text-fg-muted" aria-label="Position pages" data-testid="positions-pager">
          <span data-testid="positions-range">{rangeLabel(page.offset, page.items.length, total, page.totalIsLowerBound)}</span>
          <span className="ml-auto flex items-center gap-2">
            <select value={size} onChange={e => { setSize(Number(e.target.value) as PageSize); setOffset(0); }} aria-label="Rows per page" className="rounded-md border border-line-strong bg-surface-sunken px-1.5 py-1 text-xs">
              {PAGE_SIZES.map(s => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <Button onClick={() => setOffset(Math.max(0, offset - size))} disabled={offset === 0} data-testid="positions-prev">
              ‹ Prev
            </Button>
            <Button onClick={() => setOffset(offset + size)} disabled={!page.hasMore} data-testid="positions-next">
              Next ›
            </Button>
          </span>
        </nav>
      ) : page && total !== null ? (
        <p className="mt-2 text-xs text-fg-muted" data-testid="positions-range">
          {total.toLocaleString('en-US')} {total === 1 ? 'position' : 'positions'}
          {filtered ? ' match' : ''}
        </p>
      ) : null}
      {picking ? <PickTradesDialog existing={existing} bookId={bookId} bookName={bookName} onCancel={() => setPicking(false)} onAdd={add} find={findTrades} /> : null}
      {dialog}
    </Card>
  );
}
