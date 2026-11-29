/**
 * Server-side trade lists: one page at a time, searched, filtered and sorted
 * by the API. Nothing here loads a whole product table.
 *
 * Contract (every product table `GET /v1/{product}`):
 *   - `q`: case-insensitive substring over display name, trade ref, external
 *     id, counterparty and summary line; a row id (or a priced row's id) finds
 *     that trade; `book_id` (+ `include_sub_books=true`), `currency`,
 *     `maturity_from`/`maturity_to`, `created_from`/`created_to` (ISO dates);
 *   - `sort`: `name|created_at|updated_at|maturity|notional|currency|trade_ref|trade_date`,
 *     `-` = descending;
 *   - `fields=summary`: the list-row shape (display name, trade ref, external
 *     id, counterparty, currency, notional, start, maturity, trade date,
 *     summary line, books, book ids, updated_at);
 *   - `page{limit, offset, has_more, total, total_exact}`; `total` is exact up
 *     to 100k, a lower bound above (`total_exact: false`).
 * Plus `GET /v1/trades/search?q=&product_kind=&not_in_book_id=&limit=` (every
 * product table, summary rows) and `GET /v1/books/{id}/positions` paged with
 * `q`/`currency`/`product_kind`/`include_sub_books`/`sort`, each position
 * carrying the trade's summary (`trade`).
 *
 * A server without these (a release before the paged lists) ignores the
 * unknown parameters and answers without `page.total`: the page is shown as
 * it is (saved order, no search) and `filtersSupported` is false so the page
 * can say so.
 */
import { orchestratorGet } from './orchestrator';
import { withListQuery } from './crud';
import type { OrchestratorResult } from './types';
import type { PositionResponse, ProductKind } from './portfolio';
import { BOOKS_PATH } from './portfolio';

export const PAGE_SIZES = [50, 200] as const;
export type PageSize = (typeof PAGE_SIZES)[number];

/** Sortable list columns (server keys). */
export type TradeSortKey = 'name' | 'created_at' | 'updated_at' | 'maturity' | 'notional' | 'currency' | 'trade_ref' | 'trade_date';

export interface TradeListFilters {
  q?: string;
  currency?: string;
  bookId?: string;
  includeSubBooks?: boolean;
  maturityFrom?: string;
  maturityTo?: string;
  createdFrom?: string;
  createdTo?: string;
}

export interface TradeListQuery extends TradeListFilters {
  sort?: { key: TradeSortKey; dir: 'asc' | 'desc' };
  limit: number;
  offset: number;
}

/** One list row. */
export interface TradeSummary {
  /** Server row id of the trade record. */
  id: string;
  kind?: ProductKind;
  /** What the product page route takes: the record's local id, else the row id. */
  routeId: string;
  /** Display name. */
  name: string;
  /** The trade's id in the booking system (e.g. IRS-2026-000123). */
  tradeRef: string | null;
  externalId: string | null;
  counterparty: string | null;
  currency: string | null;
  notional: number | null;
  start: string | null;
  maturity: string | null;
  tradeDate: string | null;
  /** One descriptive line written by the server, e.g. `Payer 2.5% vs EURIBOR_6M`. */
  summaryLine: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** Names of the books the trade sits in. */
  books: string[];
  /** Ids of those books (when the server gives them). */
  bookIds: string[];
}

export interface TradePage {
  items: TradeSummary[];
  limit: number;
  offset: number;
  hasMore: boolean;
  /** Matching rows (null when the server does not count). */
  total: number | null;
  /** True when `total` is a lower bound (more than the server counts exactly). */
  totalIsLowerBound: boolean;
  /** False on a server without search, filters and counts (see the module comment). */
  filtersSupported: boolean;
}

const PRICED_SUFFIX = ' · priced';

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** First value found under one of `keys`, depth first, bounded (a request JSON is small but nested). */
function findDeep(value: unknown, keys: string[], depth = 0): unknown {
  if (depth > 6 || !value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const v of value) {
      const got = findDeep(v, keys, depth + 1);
      if (got !== undefined) return got;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && typeof obj[k] !== 'object') return obj[k];
  for (const v of Object.values(obj)) {
    const got = findDeep(v, keys, depth + 1);
    if (got !== undefined) return got;
  }
  return undefined;
}

function bookIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map(b => (b && typeof b === 'object' ? str((b as Record<string, unknown>).id) : null)).filter((b): b is string => !!b);
}

function bookNames(v: unknown): string[] {
  if (!Array.isArray(v)) return typeof v === 'string' && v ? [v] : [];
  return v
    .map(b => (typeof b === 'string' ? b : b && typeof b === 'object' ? str((b as Record<string, unknown>).name) ?? str((b as Record<string, unknown>).book_name) : null))
    .filter((b): b is string => !!b);
}

/**
 * A list row from either the summary shape or a full row (older servers).
 * Summary: `display_name` is what lists show and `name` the stored row name
 * (a portal save's route key). Full row: the display name of a portal-saved
 * trade lives in `request.name`, its route key in `request.local_id`.
 */
export function normalizeTradeRow(raw: Record<string, unknown>, kind?: ProductKind): TradeSummary {
  const request = (raw.request && typeof raw.request === 'object' ? raw.request : null) as Record<string, unknown> | null;
  const isRecord = request?.__wrapper__ === true;
  const form = isRecord ? ((request?.request ?? request) as unknown) : request;
  const id = String(raw.id ?? raw.trade_id ?? '');
  const name =
    str(raw.display_name) ??
    str(raw.trade_name) ??
    (isRecord ? str(request?.name) : null) ??
    str(raw.name) ??
    id;
  const isSummary = raw.display_name !== undefined;
  const routeId =
    str(raw.local_id) ?? str(raw.trade_local_id) ?? (isRecord ? str(request?.local_id) : null) ?? (isSummary ? str(raw.name) : null) ?? id;
  const kindOut = (str(raw.product_kind) as ProductKind | null) ?? kind;
  return {
    id,
    ...(kindOut ? { kind: kindOut } : {}),
    routeId,
    name,
    tradeRef: str(raw.trade_ref),
    externalId: str(raw.external_id) ?? str(raw.trade_external_id),
    counterparty: str(raw.counterparty),
    currency: str(raw.currency) ?? str(findDeep(form, ['currency', 'ccy'])),
    notional: num(raw.notional) ?? num(findDeep(form, ['notional', 'face_amount', 'faceAmount', 'nominal'])),
    start: str(raw.start) ?? str(raw.start_date) ?? str(raw.effective_date) ?? str(findDeep(form, ['effective_date', 'issue_date', 'start_date', 'settlement_date'])),
    maturity:
      str(raw.maturity) ??
      str(raw.maturity_date) ??
      str(raw.termination_date) ??
      str(findDeep(form, ['termination_date', 'maturity_date', 'maturity', 'exercise_date', 'end_date'])),
    tradeDate: str(raw.trade_date),
    summaryLine: str(raw.summary_line),
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
    books: bookNames(raw.books ?? raw.book_names),
    bookIds: Array.isArray(raw.book_ids) ? raw.book_ids.filter((b): b is string => typeof b === 'string') : bookIds(raw.books),
  };
}

/** The record id a priced row belongs to (its name is `<record id> · priced`), else null. */
export function recordIdOfPricedRowName(name: string | null | undefined): string | null {
  return typeof name === 'string' && name.endsWith(PRICED_SUFFIX) ? name.slice(0, -PRICED_SUFFIX.length) : null;
}

/** Query parameters of a trade list call (shared by the product lists and the positions table). */
export function filterParams(f: TradeListFilters): Record<string, string | undefined> {
  return {
    book_id: f.bookId || undefined,
    include_sub_books: f.bookId && f.includeSubBooks ? 'true' : undefined,
    currency: f.currency || undefined,
    maturity_from: f.maturityFrom || undefined,
    maturity_to: f.maturityTo || undefined,
    created_from: f.createdFrom || undefined,
    created_to: f.createdTo || undefined,
  };
}

function sortParam(sort: TradeListQuery['sort']): string | undefined {
  return sort ? `${sort.dir === 'desc' ? '-' : ''}${sort.key}` : undefined;
}

interface RawPage {
  items?: Array<Record<string, unknown>>;
  page?: { limit?: number; offset?: number; has_more?: boolean; total?: number | string | null; total_is_lower_bound?: boolean; total_exact?: boolean };
}

function readTotal(page: RawPage['page']): { total: number | null; lowerBound: boolean; supported: boolean } {
  const t = page?.total;
  if (t === undefined) return { total: null, lowerBound: false, supported: false };
  if (t === null) return { total: null, lowerBound: false, supported: true };
  if (typeof t === 'string') {
    const n = Number(t.replace(/[^0-9.]/g, ''));
    return { total: Number.isFinite(n) ? n : null, lowerBound: t.includes('>'), supported: true };
  }
  return { total: t, lowerBound: page?.total_is_lower_bound === true || page?.total_exact === false, supported: true };
}

function toPage(data: RawPage, query: { limit: number; offset: number }, kind?: ProductKind): TradePage {
  const items = (data.items ?? []).map(r => normalizeTradeRow(r, kind));
  const t = readTotal(data.page);
  return {
    items,
    limit: data.page?.limit ?? query.limit,
    offset: data.page?.offset ?? query.offset,
    hasMore: data.page?.has_more === true,
    total: t.total,
    totalIsLowerBound: t.lowerBound,
    filtersSupported: t.supported,
  };
}

/** Servers that answered a summary page without names (before the summary shape): ask for full rows there. */
const fullRowsFor = new Set<string>();

/** One page of a product table's trades, as list rows. */
export async function listTradePage(entityPath: string, query: TradeListQuery, kind?: ProductKind): Promise<OrchestratorResult<TradePage>> {
  const call = (fields: 'full' | 'summary') =>
    orchestratorGet<RawPage>(
      withListQuery(entityPath, {
        limit: query.limit,
        offset: query.offset,
        q: query.q,
        sort: sortParam(query.sort),
        fields,
        extra: filterParams(query),
      }),
    );
  let res = await call(fullRowsFor.has(entityPath) ? 'full' : 'summary');
  if (!res.ok) return res;
  // An older summary has no display name, no counts: re-read this page in full once and remember.
  if (!fullRowsFor.has(entityPath) && res.data.page?.total === undefined && (res.data.items ?? []).some(r => r.request === undefined || isEmptyObject(r.request))) {
    fullRowsFor.add(entityPath);
    res = await call('full');
    if (!res.ok) return res;
  }
  return { ...res, data: toPage(res.data, query, kind) };
}

function isEmptyObject(v: unknown): boolean {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0;
}

/** TEST-ONLY. */
export function __resetTradeListModeForTests(): void {
  fullRowsFor.clear();
}

export interface TradeSearchQuery {
  q: string;
  productKind?: ProductKind;
  /** Leave out the trades this book already holds. */
  notInBookId?: string;
  limit?: number;
}

export interface TradeSearchResult {
  items: TradeSummary[];
  /** Matching rows over every table (null when the server does not count). */
  total: number | null;
  hasMore: boolean;
}

/** `GET /v1/trades/search`: trades of every product table (or one) by `q`, summary rows. */
export async function searchTrades(query: TradeSearchQuery): Promise<OrchestratorResult<TradeSearchResult>> {
  const params = new URLSearchParams();
  params.set('q', query.q.trim());
  if (query.productKind) params.set('product_kind', query.productKind);
  if (query.notInBookId) params.set('not_in_book_id', query.notInBookId);
  params.set('limit', String(query.limit ?? 50));
  const res = await orchestratorGet<RawPage | Array<Record<string, unknown>>>(`/v1/trades/search?${params.toString()}`, { quiet: true });
  if (!res.ok) return res;
  const data = Array.isArray(res.data) ? { items: res.data } : res.data;
  const t = readTotal(data.page);
  return {
    ...res,
    data: {
      items: (data.items ?? []).map(r => normalizeTradeRow(r, query.productKind)),
      total: t.total,
      hasMore: data.page?.has_more === true,
    },
  };
}

/** Sortable position columns (server keys). */
export type PositionSortKey = 'created_at' | 'updated_at' | 'quantity' | 'name' | 'maturity' | 'notional' | 'currency' | 'trade_ref' | 'product_kind';

export interface PositionsQuery {
  q?: string;
  currency?: string;
  productKind?: ProductKind;
  includeSubBooks?: boolean;
  sort?: { key: PositionSortKey; dir: 'asc' | 'desc' };
  limit: number;
  offset: number;
}

export interface PositionsPage {
  items: PositionResponse[];
  limit: number;
  offset: number;
  hasMore: boolean;
  total: number | null;
  totalIsLowerBound: boolean;
  filtersSupported: boolean;
}

/** One page of a book's positions, filtered by the API. */
export async function listPositionsPage(bookId: string, query: PositionsQuery): Promise<OrchestratorResult<PositionsPage>> {
  const path = withListQuery(`${BOOKS_PATH}/${encodeURIComponent(bookId)}/positions`, {
    limit: query.limit,
    offset: query.offset,
    q: query.q,
    sort: query.sort ? `${query.sort.dir === 'desc' ? '-' : ''}${query.sort.key}` : undefined,
    extra: { currency: query.currency, product_kind: query.productKind, include_sub_books: query.includeSubBooks ? 'true' : undefined },
  });
  const res = await orchestratorGet<{ items?: PositionResponse[]; page?: RawPage['page'] }>(path);
  if (!res.ok) return res;
  const t = readTotal(res.data.page);
  return {
    ...res,
    data: {
      items: res.data.items ?? [],
      limit: res.data.page?.limit ?? query.limit,
      offset: res.data.page?.offset ?? query.offset,
      hasMore: res.data.page?.has_more === true,
      total: t.total,
      totalIsLowerBound: t.lowerBound,
      filtersSupported: t.supported,
    },
  };
}

/** "1–50 of 28,500" / "1–50 of 100,000+" / "51–100". */
export function rangeLabel(offset: number, shown: number, total: number | null, lowerBound: boolean): string {
  if (shown === 0) return total === 0 || total === null ? 'No rows' : `0 of ${total.toLocaleString('en-US')}`;
  const range = `${(offset + 1).toLocaleString('en-US')}–${(offset + shown).toLocaleString('en-US')}`;
  if (total === null) return range;
  return `${range} of ${total.toLocaleString('en-US')}${lowerBound ? '+' : ''}`;
}
