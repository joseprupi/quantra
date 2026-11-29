// TEST-ONLY in-memory stand-in for a `lib/api/crud.ts` NamedCrudClient.
//
// Backs the wrappedStore/product-store unit tests now that the stores are
// backend-backed: rows live in a Map keyed by a fake UUID, and
// every verb resolves an `ok` OrchestratorResult synchronously. Never import
// this from production code.
import type { NamedCrudClient } from '../api/crud';

interface FakeRow {
  id: string;
  name: string;
  request: unknown;
  created_at: string;
  updated_at: string;
  deleted_at: null;
}

/**
 * `searching: true` behaves like a server with the paged list contract: `q`
 * matches the row name or the display name, pages honour `limit`/`offset`,
 * and `page.total` is set. Without it the fake answers like an older server
 * (every row in one page, no total, `q` ignored).
 */
export function makeFakeCrudClient(opts: { searching?: boolean } = {}): NamedCrudClient<any, any, any, any> & {
  rows: Map<string, FakeRow>;
  reset(): void;
  listCalls: Array<Record<string, unknown> | undefined>;
} {
  const rows = new Map<string, FakeRow>();
  const listCalls: Array<Record<string, unknown> | undefined> = [];
  let seq = 0;

  const ok = <T>(data: T) => ({ ok: true as const, data, duration_ms: 0 });

  return {
    rows,
    listCalls,
    reset() {
      rows.clear();
    },
    async create(body: any) {
      const now = new Date().toISOString();
      const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
      const row: FakeRow = {
        id,
        name: body.name,
        request: body.request,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
      rows.set(id, row);
      return ok(row);
    },
    async list(params?: { limit?: number; offset?: number; q?: string }) {
      listCalls.push(params as Record<string, unknown> | undefined);
      if (!opts.searching) {
        return ok({
          items: Array.from(rows.values()),
          page: { limit: 200, offset: 0, has_more: false },
        });
      }
      const q = (params?.q ?? '').toLowerCase();
      const all = Array.from(rows.values()).filter(r => {
        if (!q) return true;
        const display = (r.request as { name?: unknown } | null)?.name;
        return `${r.name} ${typeof display === 'string' ? display : ''}`.toLowerCase().includes(q);
      });
      const limit = params?.limit ?? 50;
      const offset = params?.offset ?? 0;
      return ok({
        items: all.slice(offset, offset + limit),
        page: { limit, offset, has_more: offset + limit < all.length, total: all.length },
      });
    },
    async get(id: string) {
      return ok(rows.get(id));
    },
    async patch(id: string, body: any) {
      const row = rows.get(id)!;
      const next: FakeRow = {
        ...row,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.request !== undefined ? { request: body.request } : {}),
        updated_at: new Date().toISOString(),
      };
      rows.set(id, next);
      return ok(next);
    },
    async delete(id: string) {
      rows.delete(id);
      return ok(undefined as void);
    },
    async restore(id: string) {
      return ok(rows.get(id));
    },
  };
}
