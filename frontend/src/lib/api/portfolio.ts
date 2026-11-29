/**
 * Portfolio: books, positions and market snapshots.
 *
 * Entities (owner-scoped, versioned, soft delete):
 *   - `/v1/books`              a tree of books (parent reference), reporting currency
 *   - `/v1/books/{id}/positions` the positions of a book (list, bulk add); `/v1/positions/{id}` one position
 *   - `/v1/market-snapshots`   a named, frozen set of market objects (pinned versions) and the
 *                              market-data quote values resolved for them at its as-of date
 *
 * Pricing with a snapshot: every `/v1/price/*` route takes an optional
 * `market_snapshot_id`; the curves and surfaces are read at the pinned
 * versions and the quotes from the snapshot, never from the live catalog.
 *
 * The shapes are the generated orchestrator schemas (`_generated/orchestrator.d.ts`).
 */
import * as crud from './crud';
import { orchestratorDelete, orchestratorGet, orchestratorPatch, orchestratorPost } from './orchestrator';
import type { components } from './_generated/orchestrator';
import type { OrchestratorResult } from './types';

export const BOOKS_PATH = '/v1/books';
export const POSITIONS_PATH = '/v1/positions';
export const MARKET_SNAPSHOTS_PATH = '/v1/market-snapshots';

type Schemas = components['schemas'];

// Books ------------------------------------------------------------------

export type BookBody = Schemas['BookCreate'];
export type BookUpdate = Schemas['BookUpdate'];
/** A book; `position_count`/`child_count` count live rows directly under it, `children` only with `?tree=true`. */
export type BookResponse = Schemas['BookResponse'];
export type Page<T> = { items?: T[]; page?: Partial<Schemas['PageMeta']> };

export const books = crud.makeNamedCrudClient<BookBody, BookUpdate, BookResponse, Schemas['BookPage']>(BOOKS_PATH);

/** `GET /v1/books?tree=true`: the books nested by parent, with position counts. */
export function listBookTree(): Promise<OrchestratorResult<Page<BookResponse> | BookResponse[]>> {
  return orchestratorGet(`${BOOKS_PATH}?tree=true&limit=1000`);
}

/** Delete a book; `cascade` also soft-deletes its positions and sub-books. */
export function deleteBook(id: string, opts?: { cascade?: boolean; changeReason?: string }): Promise<OrchestratorResult<void>> {
  return orchestratorDelete(`${BOOKS_PATH}/${encodeURIComponent(id)}${opts?.cascade ? '?cascade=true' : ''}`, {
    changeReason: opts?.changeReason,
  });
}

export interface BookNode {
  book: BookResponse;
  children: BookNode[];
  depth: number;
  /** Positions in this book. */
  positions: number;
  /** Positions in this book and every book below it. */
  totalPositions: number;
}

/**
 * The book tree from either a nested listing (`children`) or a flat one
 * (`parent_book_id`). A book whose parent is missing is shown as a root;
 * a cycle (which the API refuses) cannot loop here.
 */
export function buildBookTree(listing: Page<BookResponse> | BookResponse[] | null | undefined): BookNode[] {
  const roots = Array.isArray(listing) ? listing : (listing?.items ?? []);
  const flat = new Map<string, BookResponse>();
  const walk = (b: BookResponse, parent?: string) => {
    if (flat.has(b.id)) return;
    flat.set(b.id, { ...b, parent_book_id: b.parent_book_id ?? parent ?? null });
    for (const c of b.children ?? []) walk(c, b.id);
  };
  for (const b of roots) walk(b);
  const byParent = new Map<string | null, BookResponse[]>();
  for (const b of flat.values()) {
    const parent = b.parent_book_id && flat.has(b.parent_book_id) ? b.parent_book_id : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), b]);
  }
  const seen = new Set<string>();
  const make = (b: BookResponse, depth: number): BookNode => {
    seen.add(b.id);
    const kids = (byParent.get(b.id) ?? [])
      .filter(c => !seen.has(c.id))
      .sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }))
      .map(c => make(c, depth + 1));
    const positions = b.position_count ?? 0;
    return {
      book: b,
      children: kids,
      depth,
      positions,
      totalPositions: positions + kids.reduce((s, k) => s + k.totalPositions, 0),
    };
  };
  return (byParent.get(null) ?? [])
    .sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }))
    .map(b => make(b, 0));
}

/** Every node of a tree, depth first. */
export function flattenBookTree(nodes: BookNode[]): BookNode[] {
  return nodes.flatMap(n => [n, ...flattenBookTree(n.children)]);
}

/** Ids of a book and every book below it (a parent cannot be one of them). */
export function descendantIds(nodes: BookNode[], id: string): Set<string> {
  const node = flattenBookTree(nodes).find(n => n.book.id === id);
  return new Set(node ? flattenBookTree([node]).map(n => n.book.id) : [id]);
}

// Positions --------------------------------------------------------------

export type PositionBody = Schemas['PositionCreate'];
export type ProductKind = PositionBody['product_kind'];
/** A position; `trade_id` is the trade's record row id, `trade_name` is null once the trade is deleted. */
export type PositionResponse = Schemas['PositionResponse'];
export type PositionsRemoved = Schemas['PositionsRemoved'];

export async function listBookPositions(bookId: string): Promise<OrchestratorResult<PositionResponse[]>> {
  const out: PositionResponse[] = [];
  for (let offset = 0; offset < 100_000; offset += 500) {
    const res = await orchestratorGet<Page<PositionResponse>>(
      `${BOOKS_PATH}/${encodeURIComponent(bookId)}/positions?limit=500&offset=${offset}`,
    );
    if (!res.ok) return res;
    out.push(...(res.data.items ?? []));
    if (!res.data.page?.has_more) return { ...res, data: out };
  }
  return { ok: true, data: out, duration_ms: 0 };
}

export function addBookPositions(
  bookId: string,
  positions: PositionBody[],
  opts?: { changeReason?: string },
): Promise<OrchestratorResult<Schemas['PositionPage']>> {
  return orchestratorPost(`${BOOKS_PATH}/${encodeURIComponent(bookId)}/positions`, { positions }, opts);
}

export function patchPosition(
  id: string,
  body: Partial<Pick<PositionBody, 'quantity' | 'external_id' | 'note'>>,
): Promise<OrchestratorResult<PositionResponse>> {
  const version = crud.knownVersion(POSITIONS_PATH, id);
  return orchestratorPatch(`${POSITIONS_PATH}/${encodeURIComponent(id)}`, body, version !== undefined ? { ifMatch: `"${version}"` } : undefined);
}

export function deletePosition(id: string): Promise<OrchestratorResult<void>> {
  return orchestratorDelete(`${POSITIONS_PATH}/${encodeURIComponent(id)}`);
}

/** `POST /v1/books/{id}/positions:remove`: soft-delete several positions in one transaction. */
export function removeBookPositions(
  bookId: string,
  positionIds: string[],
  opts?: { changeReason?: string },
): Promise<OrchestratorResult<PositionsRemoved>> {
  return orchestratorPost(`${BOOKS_PATH}/${encodeURIComponent(bookId)}/positions:remove`, { position_ids: positionIds }, opts);
}

/** `GET /v1/{product}/{trade}/positions`: the books a trade sits in. */
export function listTradePositions(productApiPath: string, tradeId: string): Promise<OrchestratorResult<Page<PositionResponse>>> {
  return orchestratorGet(`${productApiPath}/${encodeURIComponent(tradeId)}/positions`, { quiet: true });
}

// Market snapshots -------------------------------------------------------

export type SnapshotItemKind = Schemas['SnapshotItemRef']['kind'];

export const SNAPSHOT_ITEM_KINDS: SnapshotItemKind[] = [
  'curve_set',
  'curve',
  'vol_surface',
  'credit_curve',
  'index',
  'swaption_model',
  'commodity_curve',
  'commodity_spot_price',
  'fx_spot',
];

/** A pinned object: `name` is its name at the pinned version. */
export type SnapshotItem = Schemas['SnapshotItem'];
export type SnapshotQuote = Schemas['SnapshotQuote'];
/** An item whose own date is after the snapshot's as-of (kept; a price at the snapshot date that reads it is refused). */
export type SnapshotWarning = Schemas['SnapshotWarning'];
/** A quote id the items reference that market data could not resolve when the snapshot was built. */
export type UnresolvedQuote = Schemas['UnresolvedQuote'];
export type MarketSnapshotResponse = Schemas['MarketSnapshotResponse'];
export type SnapshotStatus = MarketSnapshotResponse['status'];
export type SnapshotSource = MarketSnapshotResponse['source'];
export type MarketSnapshotCreate = Schemas['MarketSnapshotCreate'];

export const marketSnapshots = crud.makeNamedCrudClient<
  MarketSnapshotCreate,
  Schemas['MarketSnapshotUpdate'],
  MarketSnapshotResponse,
  Schemas['MarketSnapshotPage']
>(MARKET_SNAPSHOTS_PATH);

export function refreezeSnapshot(id: string): Promise<OrchestratorResult<MarketSnapshotResponse>> {
  return orchestratorPost(`${MARKET_SNAPSHOTS_PATH}/${encodeURIComponent(id)}:refreeze`, {});
}

export function listSnapshotItems(id: string, opts: { limit: number; offset: number }): Promise<OrchestratorResult<Page<SnapshotItem>>> {
  return orchestratorGet(`${MARKET_SNAPSHOTS_PATH}/${encodeURIComponent(id)}/items?limit=${opts.limit}&offset=${opts.offset}`);
}

export function listSnapshotQuotes(
  id: string,
  opts: { limit: number; offset: number; search?: string },
): Promise<OrchestratorResult<Page<SnapshotQuote>>> {
  const q = new URLSearchParams({ limit: String(opts.limit), offset: String(opts.offset) });
  if (opts.search?.trim()) q.set('q', opts.search.trim());
  return orchestratorGet(`${MARKET_SNAPSHOTS_PATH}/${encodeURIComponent(id)}/quotes?${q.toString()}`);
}

export const itemCount = (s: MarketSnapshotResponse): number | null => s.item_count ?? s.items?.length ?? null;
export const quoteCount = (s: MarketSnapshotResponse): number | null => s.quote_count ?? s.quotes?.length ?? null;
