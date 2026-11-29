// Header search: trades of every product by name, trade ref, counterparty,
// external id or row id
// (`/v1/trades/search`, a few rows). ↑/↓ choose, Enter opens, Escape closes;
// Ctrl+K (⌘K) focuses it from anywhere.
import { useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { TradeSummary } from '../lib/api/tradeList';
import { findTrades, productLabel, tradeHref, type FindTradesQuery, type FoundTrades } from '../lib/portfolio/products';

const LIMIT = 8;
const DEBOUNCE_MS = 250;

export default function TradeSearch({ find = findTrades }: { find?: (q: FindTradesQuery) => Promise<FoundTrades> }) {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<FoundTrades | null>(null);
  const [active, setActive] = useState(0);
  const [failed, setFailed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const listId = useId();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    const q = text.trim();
    if (!q) {
      setFound(null);
      return;
    }
    const mine = ++seq.current;
    const timer = setTimeout(() => {
      find({ q, limit: LIMIT })
        .then(r => {
          if (mine !== seq.current) return;
          setFound(r);
          setFailed(false);
          setActive(0);
        })
        .catch(() => {
          if (mine !== seq.current) return;
          setFound({ items: [], total: 0, hasMore: false, failed: [] });
          setFailed(true);
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, find]);

  const items = (found?.items ?? []).filter(t => t.kind && tradeHref(t.kind, t));
  const go = (t: TradeSummary) => {
    const href = t.kind ? tradeHref(t.kind, t) : undefined;
    if (!href) return;
    setOpen(false);
    setText('');
    navigate(href);
  };

  return (
    <div ref={root} className="relative" data-testid="trade-search">
      <input
        ref={input}
        type="search"
        role="combobox"
        aria-expanded={open && !!text.trim()}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-label="Search trades"
        placeholder="Search trades  Ctrl K"
        value={text}
        onChange={e => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive(a => Math.min(items.length - 1, a + 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive(a => Math.max(0, a - 1));
          } else if (e.key === 'Enter' && items[active]) {
            e.preventDefault();
            go(items[active]);
          } else if (e.key === 'Escape') {
            setOpen(false);
            input.current?.blur();
          }
        }}
        className="w-56 rounded-lg border border-line-strong bg-surface-sunken px-3 py-1.5 text-sm text-fg focus:w-72 focus:border-accent focus:outline-none"
        data-testid="trade-search-input"
      />
      {open && text.trim() ? (
        <ul id={listId} role="listbox" className="absolute right-0 top-full z-50 mt-2 max-h-96 w-96 overflow-y-auto rounded-lg border border-line bg-surface-raised py-1 shadow-xl">
          {found === null ? (
            <li className="px-3 py-2 text-xs text-fg-muted">Searching…</li>
          ) : failed ? (
            <li className="px-3 py-2 text-xs text-error">The search failed.</li>
          ) : items.length === 0 ? (
            <li className="px-3 py-2 text-xs text-fg-muted">No trade matches.</li>
          ) : (
            items.map((t, i) => (
              <li
                key={`${t.kind}:${t.id}`}
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => setActive(i)}
                onMouseDown={e => {
                  e.preventDefault();
                  go(t);
                }}
                className={`cursor-pointer px-3 py-1.5 text-sm ${i === active ? 'bg-surface-hover text-fg' : 'text-fg-secondary'}`}
                data-testid="trade-search-result"
              >
                <span className="block truncate text-fg">{t.name}</span>
                <span className="block truncate text-xs text-fg-muted">
                  {[productLabel(t.kind ?? ''), t.tradeRef ?? t.externalId, t.counterparty, t.summaryLine, t.maturity].filter(Boolean).join(' · ')}
                </span>
              </li>
            ))
          )}
          {found && (found.hasMore || (found.total ?? 0) > items.length) ? (
            <li className="border-t border-line px-3 py-1.5 text-xs text-fg-muted">More trades match: refine the search.</li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
