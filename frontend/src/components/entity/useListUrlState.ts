import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PAGE_SIZES, type PageSize, type TradeListFilters, type TradeSortKey } from '../../lib/api/tradeList';

/** The list state kept in the URL (bookmarkable, back/forward restores it). */
export interface ListUrlState extends TradeListFilters {
  /** `key` is a trade sort key, or one of the `sortKeys` a list declares (run results). */
  sort: { key: TradeSortKey; dir: 'asc' | 'desc' } | null;
  /** 1-based. */
  page: number;
  size: PageSize;
}

const KEYS = {
  q: 'q',
  currency: 'ccy',
  bookId: 'book',
  includeSubBooks: 'sub',
  maturityFrom: 'mfrom',
  maturityTo: 'mto',
  createdFrom: 'cfrom',
  createdTo: 'cto',
  sort: 'sort',
  page: 'page',
  size: 'size',
} as const;

export const TRADE_SORT_KEYS: readonly string[] = ['name', 'created_at', 'updated_at', 'maturity', 'notional', 'currency', 'trade_ref'];
const ISO = /^\d{4}-\d{2}-\d{2}$/;

function isoOrUndefined(v: string | null): string | undefined {
  return v && ISO.test(v) ? v : undefined;
}

export function parseListUrl(
  params: URLSearchParams,
  defaultSort: ListUrlState['sort'],
  sortKeys: readonly string[] = TRADE_SORT_KEYS,
): ListUrlState {
  const rawSort = params.get(KEYS.sort);
  let sort = defaultSort;
  if (rawSort) {
    const dir = rawSort.startsWith('-') ? 'desc' : 'asc';
    const key = rawSort.replace(/^[-+]/, '') as TradeSortKey;
    if (sortKeys.includes(key)) sort = { key, dir };
  }
  const page = Math.max(1, Math.floor(Number(params.get(KEYS.page)) || 1));
  const sizeRaw = Number(params.get(KEYS.size));
  const size = (PAGE_SIZES as readonly number[]).includes(sizeRaw) ? (sizeRaw as PageSize) : PAGE_SIZES[0];
  const currency = params.get(KEYS.currency)?.trim().toUpperCase() || undefined;
  return {
    q: params.get(KEYS.q) ?? undefined,
    currency,
    bookId: params.get(KEYS.bookId) || undefined,
    includeSubBooks: params.get(KEYS.includeSubBooks) === '1',
    maturityFrom: isoOrUndefined(params.get(KEYS.maturityFrom)),
    maturityTo: isoOrUndefined(params.get(KEYS.maturityTo)),
    createdFrom: isoOrUndefined(params.get(KEYS.createdFrom)),
    createdTo: isoOrUndefined(params.get(KEYS.createdTo)),
    sort,
    page,
    size,
  };
}

/** Write a state into a copy of `params` (other parameters are kept); defaults are left out. */
export function writeListUrl(params: URLSearchParams, state: ListUrlState, defaultSort: ListUrlState['sort']): URLSearchParams {
  const next = new URLSearchParams(params);
  const set = (key: string, value: string | undefined | null | false) => {
    if (value === undefined || value === null || value === false || value === '') next.delete(key);
    else next.set(key, value);
  };
  set(KEYS.q, state.q?.trim() || undefined);
  set(KEYS.currency, state.currency);
  set(KEYS.bookId, state.bookId);
  set(KEYS.includeSubBooks, state.bookId && state.includeSubBooks ? '1' : undefined);
  set(KEYS.maturityFrom, state.maturityFrom);
  set(KEYS.maturityTo, state.maturityTo);
  set(KEYS.createdFrom, state.createdFrom);
  set(KEYS.createdTo, state.createdTo);
  const sortText = state.sort ? `${state.sort.dir === 'desc' ? '-' : ''}${state.sort.key}` : undefined;
  const defaultText = defaultSort ? `${defaultSort.dir === 'desc' ? '-' : ''}${defaultSort.key}` : undefined;
  set(KEYS.sort, sortText !== defaultText ? sortText ?? '' : undefined);
  set(KEYS.page, state.page > 1 ? String(state.page) : undefined);
  set(KEYS.size, state.size !== PAGE_SIZES[0] ? String(state.size) : undefined);
  return next;
}

/** True when any filter (search included) narrows the list. */
export function hasFilters(s: TradeListFilters): boolean {
  return !!(s.q?.trim() || s.currency || s.bookId || s.maturityFrom || s.maturityTo || s.createdFrom || s.createdTo);
}

/**
 * List state synced with the URL. `update` merges a change; any change other
 * than the page itself goes back to page 1.
 */
export function useListUrlState(defaultSort: ListUrlState['sort'], sortKeys: readonly string[] = TRADE_SORT_KEYS) {
  const [params, setParams] = useSearchParams();
  // Callers pass a fresh object each render: keep one per sort value.
  const sortKey = defaultSort ? `${defaultSort.dir === 'desc' ? '-' : ''}${defaultSort.key}` : '';
  const stableDefault = useMemo<ListUrlState['sort']>(
    () => (sortKey ? { key: sortKey.replace(/^-/, '') as TradeSortKey, dir: sortKey.startsWith('-') ? 'desc' : 'asc' } : null),
    [sortKey],
  );
  // Callers may pass a fresh array each render: key it by content.
  const sortKeysText = sortKeys.join(',');
  const stableKeys = useMemo(() => sortKeysText.split(','), [sortKeysText]);
  const state = useMemo(() => parseListUrl(params, stableDefault, stableKeys), [params, stableDefault, stableKeys]);

  const update = useCallback(
    (change: Partial<ListUrlState>, opts?: { replace?: boolean }) => {
      setParams(
        prev => {
          const current = parseListUrl(prev, stableDefault, stableKeys);
          const resetsPage = Object.keys(change).some(k => k !== 'page');
          const merged: ListUrlState = { ...current, ...change, page: change.page ?? (resetsPage ? 1 : current.page) };
          return writeListUrl(prev, merged, stableDefault);
        },
        { replace: opts?.replace ?? false },
      );
    },
    [setParams, stableDefault, stableKeys],
  );

  const clearFilters = useCallback(
    () =>
      update({
        q: undefined,
        currency: undefined,
        bookId: undefined,
        includeSubBooks: false,
        maturityFrom: undefined,
        maturityTo: undefined,
        createdFrom: undefined,
        createdTo: undefined,
      }),
    [update],
  );

  return { state, update, clearFilters };
}
