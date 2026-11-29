// An in-memory stand-in for the portfolio routes of the API (books,
// positions, market snapshots), shaped as the P1 contract describes. Tests
// mock `lib/api/orchestrator` with `fakePortfolioApi.verbs` and assert on
// `calls`.
import type { SnapshotCoverage } from '../lib/api/snapshotCoverage';
import type { OrchestratorResult } from '../lib/api/types';
import type { BookResponse, MarketSnapshotResponse, PositionResponse, SnapshotItem, SnapshotQuote } from '../lib/api/portfolio';

/** The figures a test sets per snapshot; ids and the scope are filled in when the route answers. */
export type FakeCoverage = Pick<SnapshotCoverage, 'positions' | 'covered' | 'complete' | 'missing_items'>;

export interface FakeCall {
  method: string;
  path: string;
  body?: unknown;
}

const ok = <T,>(data: T): OrchestratorResult<T> => ({ ok: true, data, duration_ms: 1, requestId: 'req-1' });
const fail = (httpStatus: number, code: string, error: string): OrchestratorResult<never> => ({
  ok: false,
  httpStatus,
  envelope: { code, error, request_id: 'req-err' },
  duration_ms: 1,
});
const now = '2026-11-20T10:00:00Z';

export function createFakePortfolioApi() {
  const state = {
    books: [] as BookResponse[],
    positions: [] as PositionResponse[],
    snapshots: [] as MarketSnapshotResponse[],
    items: {} as Record<string, SnapshotItem[]>,
    quotes: {} as Record<string, SnapshotQuote[]>,
    lists: {} as Record<string, Array<Record<string, unknown>>>,
    /** Summary rows `/v1/trades/search` answers (`product_kind`, `id`, `name`, `external_id`, `currency`, `books`…). */
    trades: [] as Array<Record<string, unknown>>,
    /** `GET /v1/market-snapshots/{id}/coverage` per snapshot (absent: complete); incomplete ones drop out of `covers_book_id`. */
    coverage: {} as Record<string, FakeCoverage>,
  };
  const calls: FakeCall[] = [];
  let seq = 0;
  const nextId = (p: string) => `${p}-${++seq}`;

  const page = <T,>(rows: T[], query: URLSearchParams) => {
    const limit = Number(query.get('limit') ?? 50);
    const offset = Number(query.get('offset') ?? 0);
    return { items: rows.slice(offset, offset + limit), page: { limit, offset, has_more: offset + limit < rows.length, total: rows.length } };
  };
  const split = (full: string) => {
    const [path, qs] = full.split('?');
    return { path, query: new URLSearchParams(qs ?? '') };
  };
  const live = <T extends { deleted_at?: string | null }>(rows: T[]) => rows.filter(r => !r.deleted_at);

  function get(full: string): OrchestratorResult<unknown> {
    const { path, query } = split(full);
    calls.push({ method: 'GET', path: full });
    if (path === '/v1/books') {
      const rows = live(state.books).map(b => ({ ...b, position_count: live(state.positions).filter(p => p.book_id === b.id).length }));
      if (query.get('deleted') === 'only') return ok({ items: state.books.filter(b => b.deleted_at), page: { has_more: false } });
      return ok(page(rows, query));
    }
    if (path === '/v1/trades/search') {
      const q = (query.get('q') ?? '').toLowerCase();
      const kind = query.get('product_kind');
      const rows = state.trades.filter(
        t => (!kind || t.product_kind === kind) && (!q || `${t.name} ${t.external_id ?? ''}`.toLowerCase().includes(q)),
      );
      return ok(page(rows, query));
    }
    let m = path.match(/^\/v1\/books\/([^/]+)\/positions$/);
    if (m) {
      const q = (query.get('q') ?? '').toLowerCase();
      const kind = query.get('product_kind');
      const ccy = query.get('currency');
      const tradeOf = (p: PositionResponse) => state.trades.find(t => t.product_kind === p.product_kind && t.id === p.trade_id);
      const rows = live(state.positions)
        .filter(p => p.book_id === m![1])
        .map(p => ({ ...p, trade_name: p.trade_name ?? ((tradeOf(p)?.name as string | undefined) ?? null) }))
        .filter(p => (!kind || p.product_kind === kind) && (!ccy || tradeOf(p)?.currency === ccy))
        .filter(p => !q || `${p.trade_name ?? ''} ${p.external_id ?? ''}`.toLowerCase().includes(q));
      return ok(page(rows, query));
    }
    m = path.match(/^\/v1\/books\/([^/]+)$/);
    if (m) {
      const b = live(state.books).find(x => x.id === m![1]);
      return b ? ok(b) : fail(404, 'not_found', 'Not found');
    }
    const cov = path.match(/^\/v1\/market-snapshots\/([^/]+)\/coverage$/);
    if (cov) {
      const set = state.coverage[cov[1]];
      const n = live(state.positions).length;
      const scope = { market_snapshot_id: cov[1], book_id: query.get('book_id') ?? '', include_sub_books: query.get('include_sub_books') !== 'false' };
      return ok<SnapshotCoverage>({ ...scope, ...(set ?? { positions: n, covered: n, missing_items: [], complete: true }) });
    }
    if (path === '/v1/market-snapshots') {
      const covers = query.get('covers_book_id');
      if (covers) return ok(page(live(state.snapshots).filter(x => x.status === 'frozen' && (state.coverage[x.id]?.complete ?? true)), query));
      if (query.get('deleted') === 'only') return ok({ items: state.snapshots.filter(b => b.deleted_at), page: { has_more: false } });
      return ok(page(live(state.snapshots), query));
    }
    m = path.match(/^\/v1\/market-snapshots\/([^/]+)\/items$/);
    if (m) return ok(page(state.items[m[1]] ?? [], query));
    m = path.match(/^\/v1\/market-snapshots\/([^/]+)\/quotes$/);
    if (m) {
      const q = (query.get('q') ?? '').toLowerCase();
      return ok(page((state.quotes[m[1]] ?? []).filter(r => !q || r.canonical_id.toLowerCase().includes(q)), query));
    }
    m = path.match(/^\/v1\/market-snapshots\/([^/]+)$/);
    if (m) {
      const s = live(state.snapshots).find(x => x.id === m![1]);
      return s ? ok(s) : fail(404, 'not_found', 'Not found');
    }
    if (path.match(/\/versions$/)) return ok({ items: [] });
    if (path in state.lists) return ok(page(state.lists[path], query));
    return ok({ items: [], page: { has_more: false } });
  }

  function post(full: string, body: unknown): OrchestratorResult<unknown> {
    const { path } = split(full);
    calls.push({ method: 'POST', path: full, body });
    const b = (body ?? {}) as Record<string, unknown>;
    if (path === '/v1/books') {
      const row: BookResponse = { id: nextId('book'), created_at: now, updated_at: now, version: 1, name: String(b.name), currency: String(b.currency), parent_book_id: (b.parent_book_id as string) ?? null, description: (b.description as string) ?? null };
      state.books.push(row);
      return ok(row);
    }
    let m = path.match(/^\/v1\/books\/([^/]+)\/positions$/);
    if (m) {
      const added = ((b.positions as Array<Record<string, unknown>>) ?? []).map(p => {
        const row: PositionResponse = { id: nextId('pos'), book_id: m![1], product_kind: p.product_kind as PositionResponse['product_kind'], trade_id: String(p.trade_id), quantity: (p.quantity as number) ?? 1, created_at: now, updated_at: now, version: 1 };
        state.positions.push(row);
        return row;
      });
      return ok({ items: added });
    }
    m = path.match(/^\/v1\/books\/([^/]+)\/positions:remove$/);
    if (m) {
      const ids = ((b.position_ids as string[]) ?? []).filter(id => live(state.positions).some(p => p.id === id && p.book_id === m![1]));
      if (ids.length !== ((b.position_ids as string[]) ?? []).length) return fail(404, 'position_not_found', 'A position is not in this book.');
      for (const p of state.positions) if (ids.includes(p.id)) p.deleted_at = now;
      return ok({ removed: ids.length, position_ids: ids });
    }
    m = path.match(/^\/v1\/(books|market-snapshots)\/([^/]+):restore$/);
    if (m) {
      const rows = m[1] === 'books' ? state.books : state.snapshots;
      const r = rows.find(x => x.id === m![2]);
      if (r) r.deleted_at = null;
      return ok(r);
    }
    m = path.match(/^\/v1\/market-snapshots\/([^/]+):refreeze$/);
    if (m) {
      const s = state.snapshots.find(x => x.id === m![1])!;
      s.frozen_at = '2026-11-20T11:00:00Z';
      s.version = (s.version ?? 1) + 1;
      return ok(s);
    }
    if (path === '/v1/market-snapshots') {
      const row: MarketSnapshotResponse = { id: nextId('snap'), name: String(b.name), as_of: String(b.as_of), status: 'frozen', source: 'manual', created_at: now, updated_at: now, frozen_at: now, version: 1, item_count: Array.isArray(b.items) ? b.items.length : 3, quote_count: 0 };
      state.snapshots.push(row);
      return ok(row);
    }
    return fail(404, 'not_found', `No route ${path}`);
  }

  function patch(full: string, body: unknown): OrchestratorResult<unknown> {
    const { path } = split(full);
    calls.push({ method: 'PATCH', path: full, body });
    const b = body as Record<string, unknown>;
    let m = path.match(/^\/v1\/positions\/([^/]+)$/);
    if (m) {
      const p = state.positions.find(x => x.id === m![1])!;
      Object.assign(p, b, { version: (p.version ?? 1) + 1 });
      return ok(p);
    }
    m = path.match(/^\/v1\/(books|market-snapshots)\/([^/]+)$/);
    if (m) {
      const rows: Array<Record<string, unknown>> = (m[1] === 'books' ? state.books : state.snapshots) as never;
      const r = rows.find(x => x.id === m![2])!;
      Object.assign(r, b, { version: ((r.version as number) ?? 1) + 1 });
      return ok(r);
    }
    return fail(404, 'not_found', 'Not found');
  }

  function del(full: string): OrchestratorResult<void> {
    const { path, query } = split(full);
    calls.push({ method: 'DELETE', path: full });
    let m = path.match(/^\/v1\/positions\/([^/]+)$/);
    if (m) {
      const p = state.positions.find(x => x.id === m![1]);
      if (p) p.deleted_at = now;
      return ok(undefined);
    }
    m = path.match(/^\/v1\/books\/([^/]+)$/);
    if (m) {
      const id = m[1];
      const children = live(state.books).filter(b => b.parent_book_id === id);
      const held = live(state.positions).filter(p => p.book_id === id);
      if ((children.length || held.length) && query.get('cascade') !== 'true') return fail(409, 'book_not_empty', 'The book holds positions or sub-books.');
      const drop = (bid: string) => {
        const b = state.books.find(x => x.id === bid)!;
        b.deleted_at = now;
        for (const p of state.positions) if (p.book_id === bid) p.deleted_at = now;
        for (const c of state.books.filter(x => x.parent_book_id === bid && !x.deleted_at)) drop(c.id);
      };
      drop(id);
      return ok(undefined);
    }
    m = path.match(/^\/v1\/market-snapshots\/([^/]+)$/);
    if (m) {
      const s = state.snapshots.find(x => x.id === m![1]);
      if (s) s.deleted_at = now;
      return ok(undefined);
    }
    return fail(404, 'not_found', 'Not found');
  }

  const verbs = {
    orchestratorGet: (p: string) => Promise.resolve(get(p)),
    orchestratorPost: (p: string, b: unknown) => Promise.resolve(post(p, b)),
    orchestratorPatch: (p: string, b: unknown) => Promise.resolve(patch(p, b)),
    orchestratorDelete: (p: string) => Promise.resolve(del(p)),
  };

  return { state, calls, verbs, nextId };
}

export type FakePortfolioApi = ReturnType<typeof createFakePortfolioApi>;
