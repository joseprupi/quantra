// "Add trades" for a book: a server-side search over every product table
// (`/v1/trades/search`), one page of matches at a time, with a product
// filter. Picks are kept while the search changes, so trades from several
// searches can be added together. Trades already in the book are left out
// by the search (`not_in_book_id`); one known here anyway is shown
// checked-off and cannot be picked twice (the API keeps one position per
// book, product and trade). The quantity applies to every picked trade
// (signed: -1 is a short position).
import { useEffect, useMemo, useRef, useState } from 'react';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Modal from '../../components/ui/Modal';
import NumberField from '../../components/ui/NumberField';
import { inputClass } from '../../components/ui/Field';
import type { PositionBody, ProductKind } from '../../lib/api/portfolio';
import type { TradeSummary } from '../../lib/api/tradeList';
import { PRODUCTS, PRODUCT_BY_KIND, findTrades, type FindTradesQuery, type FoundTrades } from '../../lib/portfolio/products';

export interface PickTradesDialogProps {
  /** Keys `${kind}:${tradeId}` of the trades known to be in the book. */
  existing: Set<string>;
  /** The book: a search row listing it among its books is already held. */
  bookId?: string;
  bookName?: string;
  onCancel: () => void;
  /** Add the picked positions; resolve true to close the dialog. */
  onAdd: (positions: PositionBody[]) => Promise<boolean>;
  /** Test seam: the trade search (default: `/v1/trades/search`). */
  find?: (query: FindTradesQuery) => Promise<FoundTrades>;
}

const PAGE = 50;
const DEBOUNCE_MS = 250;
const keyOf = (t: { kind?: string; id: string }) => `${t.kind ?? ''}:${t.id}`;

export default function PickTradesDialog({ existing, bookId, bookName, onCancel, onAdd, find = findTrades }: PickTradesDialogProps) {
  const [found, setFound] = useState<FoundTrades | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [kind, setKind] = useState<ProductKind | 'all'>('all');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [picked, setPicked] = useState<Map<string, TradeSummary>>(new Map());
  const [quantity, setQuantity] = useState<number | null>(1);
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState<unknown>(null);
  const seq = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    find({ q: debounced, productKind: kind === 'all' ? undefined : kind, notInBookId: bookId, limit: PAGE })
      .then(r => {
        if (mine !== seq.current) return;
        setFound(r);
        setLoadError(null);
      })
      .catch(err => {
        if (mine !== seq.current) return;
        setLoadError(err);
        setFound({ items: [], total: 0, hasMore: false, failed: [] });
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
  }, [find, debounced, kind, bookId]);

  const held = (t: TradeSummary) =>
    existing.has(keyOf(t)) || (!!bookId && t.bookIds.includes(bookId)) || (!!bookName && t.bookIds.length === 0 && t.books.includes(bookName));
  const rows = useMemo(() => found?.items ?? [], [found]);
  const groups = useMemo(
    () => PRODUCTS.map(p => ({ product: p, rows: rows.filter(t => t.kind === p.kind) })).filter(g => g.rows.length > 0),
    [rows],
  );
  const pickable = rows.filter(t => !held(t));
  const allShownPicked = pickable.length > 0 && pickable.every(t => picked.has(keyOf(t)));

  const toggle = (t: TradeSummary) =>
    setPicked(prev => {
      const next = new Map(prev);
      if (next.has(keyOf(t))) next.delete(keyOf(t));
      else next.set(keyOf(t), t);
      return next;
    });

  const add = async () => {
    if (quantity === null || !Number.isFinite(quantity)) return;
    const positions: PositionBody[] = [...picked.values()]
      .filter(t => !!t.kind)
      .map(t => ({ product_kind: t.kind as ProductKind, trade_id: t.id, quantity }));
    setBusy(true);
    setAddError(null);
    try {
      await onAdd(positions);
    } catch (err) {
      setAddError(err);
    } finally {
      setBusy(false);
    }
  };

  const countLine =
    found === null
      ? ''
      : found.total !== null
        ? `${rows.length.toLocaleString('en-US')} of ${found.total.toLocaleString('en-US')} matching trades shown`
        : `${rows.length.toLocaleString('en-US')} trades shown${found.hasMore ? ' (more match)' : ''}`;

  return (
    <Modal
      title="Add trades to the book"
      onClose={onCancel}
      width="max-w-3xl"
      testId="pick-trades-dialog"
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="primary" onClick={() => void add()} disabled={busy || picked.size === 0 || quantity === null} data-testid="pick-trades-add">
            {busy ? 'Adding…' : picked.size === 0 ? 'Add positions' : `Add ${picked.size} ${picked.size === 1 ? 'position' : 'positions'}`}
          </Button>
        </>
      }
    >
      {addError ? <ErrorBanner error={addError} title="Could not add the positions" /> : null}
      {loadError ? <ErrorBanner error={loadError} title="Could not search the trades" /> : null}
      {found?.failed.length ? (
        <p className="mb-3 text-xs text-warn" role="alert">
          Could not search {found.failed.map(k => PRODUCT_BY_KIND[k].plural.toLowerCase()).join(', ')}.
        </p>
      ) : null}
      <div className="mb-3 grid gap-3 sm:grid-cols-[12rem_1fr_9rem]">
        <select value={kind} onChange={e => setKind(e.target.value as ProductKind | 'all')} className={inputClass} aria-label="Product" data-testid="pick-trades-kind">
          <option value="all">All products</option>
          {PRODUCTS.map(p => (
            <option key={p.kind} value={p.kind}>
              {p.plural}
            </option>
          ))}
        </select>
        <input
          type="search"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search trades (name, trade ref, counterparty)"
          aria-label="Search trades"
          className={inputClass}
          data-testid="pick-trades-search"
          autoFocus
        />
        <NumberField value={quantity} onChange={setQuantity} aria-label="Quantity for each" placeholder="Quantity" title="Quantity for each picked trade (signed)" />
      </div>
      <p className="mb-2 text-xs text-fg-muted" data-testid="pick-trades-count" aria-live="polite">
        {countLine}
        {loading && found ? ' · searching…' : ''}
        {found && (found.hasMore || (found.total ?? 0) > rows.length) ? ' · refine the search to see more' : ''}
        {picked.size > 0 ? ` · ${picked.size} picked` : ''}
      </p>
      {found === null ? (
        <p className="py-6 text-center text-fg-muted" role="status">
          Searching trades…
        </p>
      ) : groups.length === 0 ? (
        <p className="py-6 text-center text-fg-muted">{debounced.trim() || kind !== 'all' ? 'No trade matches.' : 'No saved trades yet. Save a trade from a product page first.'}</p>
      ) : (
        <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-line">
          <label className="flex items-center gap-2 border-b border-line bg-surface-sunken px-3 py-2 text-xs text-fg-muted">
            <input
              type="checkbox"
              checked={allShownPicked}
              onChange={() =>
                setPicked(prev => {
                  const next = new Map(prev);
                  for (const t of pickable) {
                    if (allShownPicked) next.delete(keyOf(t));
                    else next.set(keyOf(t), t);
                  }
                  return next;
                })
              }
              aria-label="Pick every shown trade"
            />
            Pick every shown trade ({pickable.length})
          </label>
          {groups.map(g => (
            <div key={g.product.kind}>
              <p className="sticky top-0 bg-surface-raised px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-fg-muted">{g.product.plural}</p>
              <ul>
                {g.rows.map(t => {
                  const already = held(t);
                  return (
                    <li key={keyOf(t)} className="border-t border-line-subtle">
                      <label className={`flex items-center gap-2 px-3 py-1.5 ${already ? 'text-fg-muted' : 'cursor-pointer hover:bg-surface-hover'}`}>
                        <input
                          type="checkbox"
                          checked={already || picked.has(keyOf(t))}
                          disabled={already}
                          onChange={() => toggle(t)}
                          data-testid="pick-trade"
                          data-trade-name={t.name}
                        />
                        <span className="min-w-0 flex-1 truncate text-fg">
                          {t.name}
                          {t.summaryLine ? <span className="ml-2 text-xs text-fg-muted">{t.summaryLine}</span> : null}
                        </span>
                        <span className="whitespace-nowrap text-xs text-fg-muted">
                          {[t.tradeRef ?? t.externalId, t.currency, t.maturity].filter(Boolean).join(' · ')}
                        </span>
                        {already ? <span className="text-xs">in this book</span> : null}
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
      <p className="mt-2 text-xs text-fg-muted">The quantity is signed: 1 holds the trade as saved, -1 holds the opposite side.</p>
    </Modal>
  );
}
