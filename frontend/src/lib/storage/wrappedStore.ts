// Wrapped store for named, user-saved product configurations.
//
// Backend-backed: each StoredEntry is ONE row in the
// product's `/v1/{product}` table, marked `request.__wrapper__ = true`.
// The save-graph rows (inline bodies the by-reference price arm
// reads via `appId`) live in the SAME tables but are NOT wrapper-marked,
// so reads filter them out — no double listing, no localStorage.
// Consolidating wrapper + graph rows into one row is an explicit
// follow-up; this keeps the page-facing contract byte-identical.
//
// Identity: the local entry id (route key, referenced by detail URLs)
// doubles as the backend row's unique `name`; the human
// display name rides inside the JSONB. Numeric-position lookup and
// bare-request import normalisation are preserved.

import { generateId } from './dataStore';
import type { NamedCrudClient } from '../api/crud';
import type { OrchestratorResult } from '../api/types';
import { unwrapResult } from '../api/apiError';

/**
 * Source-ref linkage for lazy migration.
 *
 * The localStorage product *request* (the `request` field below) is the
 * post-resolution inline/legacy-fat body: ``resolveCurveArrayQuoteIds`` has
 * already stripped every ``quote_id`` to a frozen value, and the curve ids were
 * relabelled to ``'discount'``/``'forward'``/… So the request alone can no
 * longer be migrated to the backend faithfully — it has lost both the quote-id
 * leaves (the frontend sends quote-ids, never values) and the
 * link back to the quote-id-bearing reference-data stores (``storage/curves``,
 * ``indices``, ``creditCurves``, ``volSurfaces``, ``swaptionModels``).
 *
 * ``sourceRefs`` closes that gap: at SAVE time the product page already knows
 * which saved reference entities it selected (the CurveSetSelector ids, the
 * vol-surface id, …), so we stamp those *store ids* onto the local record. The
 * migration then loads the faithful, quote-id-bearing entities from their
 * stores by id and rebuilds the persist-graph input — keeping that invariant
 * and by-ref↔inline parity. It is ADDITIVE and reversible (clearing it reverts
 * to pure-local / un-migratable), exactly like ``appId``/``appGraph``.
 *
 * Records saved BEFORE the linkage existed carry no ``sourceRefs``; the
 * migration skips them with a surfaced reason (no false success) until the
 * user re-saves.
 */
export interface StoredSourceRefs {
  /**
   * Saved-curve store ids by role. ``role`` matches the persist-graph curve key
   * (``discount``/``forward`` for swap_ir/swaption, ``discount``/``dividend``
   * for equity, ``nominal``/``inflation`` for swaps_inflation, ``discount`` for
   * cds). ``curveId`` is the ``storage/curves`` id (retains ``quote_id``s).
   */
  curves?: Array<{ role: string; curveId: string }>;
  /** Saved curve set the curves were picked from (restores the picker). */
  curveSetId?: string;
  /** Saved ``storage/indices`` id where the product references an index entity. */
  indexId?: string;
  /** Saved ``storage/creditCurves`` id (cds). */
  creditCurveId?: string;
  /** Saved ``storage/volSurfaces`` id (swaption / equity_options). */
  volSurfaceId?: string;
  /** Saved ``storage/swaptionModels`` id (swaption, when a saved model is referenced). */
  swaptionModelId?: string;
}

export interface StoredEntry<R> {
  id: string;
  name?: string;
  createdAt: string;
  updatedAt: string;
  request: R;
  /**
   * id↔uuid bridge. When this local record has been
   * persisted server-side via the CRUD surface, ``appId`` holds the server-
   * minted UUID of the root entity (e.g. the saved swap id) and the
   * price layer switches to the by-reference arm. ``appGraph``
   * carries the rest of the persisted dependency graph (curve-set + per-curve
   * UUIDs) so an idempotent re-save PATCHes rather than duplicates. Both are
   * ADDITIVE — the local ``id`` and ``request`` are untouched, so the
   * localStorage path keeps working as the dual-read fallback.
   */
  appId?: string;
  appGraph?: Record<string, unknown>;
  /** Source-ref linkage — see StoredSourceRefs. */
  sourceRefs?: StoredSourceRefs;
  /**
   * The request stored on the priced row (what `POST /v1/price/...` values
   * by reference). Kept on the trade record so duplicate, restore and export
   * reproduce the priced trade without page code.
   */
  priced?: Record<string, unknown>;
  /** Server id of this trade record row (read-only, set on load). */
  recordUuid?: string;
}

export interface SaveOptions {
  id?: string;
  name?: string;
  /** Stamp/refresh the server-side UUID bridge (see StoredEntry). */
  appId?: string;
  appGraph?: Record<string, unknown>;
  /** Stamp/refresh the source-ref linkage (see StoredSourceRefs). */
  sourceRefs?: StoredSourceRefs;
  /** Stamp/refresh the priced request (see StoredEntry.priced). */
  priced?: Record<string, unknown>;
  /** Audit reason for this write (sent as X-Change-Reason). */
  changeReason?: string;
}

/** A trade record that was soft-deleted (the page of a deleted trade). */
export interface DeletedStoredEntry<R> {
  entry: StoredEntry<R>;
  deletedAt: string | null;
}

/** Progress of a bulk read or delete (`done` of `total` when the server counts). */
export interface BulkProgress {
  done: number;
  total: number | null;
}

export interface WrappedStore<R> {
  /**
   * EVERY trade record of the table, page by page. Bulk only (export all,
   * backup, clear): lists, pickers and editors read one page or one trade.
   */
  getAll(opts?: { onProgress?: (p: BulkProgress) => void }): Promise<StoredEntry<R>[]>;
  /** One trade record by its route key (local id) or by its row id. */
  getById(id: string): Promise<StoredEntry<R> | null>;
  getRequestById(id: string): Promise<R | null>;
  /** One trade record by its server row id. */
  getByUuid(uuid: string): Promise<StoredEntry<R> | null>;
  /**
   * A soft-deleted trade record by its route key (local id) or row id, with
   * when it was deleted; null when no deleted record has that id.
   */
  findDeleted?(id: string): Promise<DeletedStoredEntry<R> | null>;
  save(request: R, opts?: SaveOptions): Promise<string>;
  delete(id: string): Promise<void>;
  clear(opts?: { onProgress?: (p: BulkProgress) => void }): Promise<void>;
  replaceAll(entries: Array<R | StoredEntry<R>>): Promise<void>;
  deriveName(request: R): string;
  exportJson(): Promise<string>;
  importJson(text: string): Promise<StoredEntry<R>[]>;
  /** Forget what this store remembers of one trade (or of all): the next read asks the API. */
  invalidate(id?: string): void;
  /** The product's CRUD client (priced rows and trade records share it). */
  readonly client: NamedCrudClient<any, any, any, any>;
}

export interface WrappedStoreOptions<R> {
  /** Legacy localStorage key — retained only as a diagnostic label. */
  storageKey: string;
  /** The product's orchestrator CRUD client (`lib/api/crud.ts`). */
  client: NamedCrudClient<any, any, any, any>;
  deriveName: (request: R) => string;
}

function isWrapped<R>(value: any): value is StoredEntry<R> {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof value.id === 'string' &&
    'request' in value
  );
}

const RECORD_KEYS = new Set([
  '__wrapper__', 'local_id', 'name', 'createdAt', 'updatedAt', 'appId', 'appGraph', 'sourceRefs', 'priced', 'id',
]);

/** The form of a record saved with its fields at the top level. */
function flatForm(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) if (!RECORD_KEYS.has(k)) out[k] = v;
  return out;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normaliseInto<R>(value: unknown): { entries: StoredEntry<R>[]; migrated: boolean } {
  if (!Array.isArray(value)) return { entries: [], migrated: false };
  let migrated = false;
  const entries: StoredEntry<R>[] = [];
  for (const item of value) {
    if (isWrapped<R>(item)) {
      entries.push({
        id: item.id || generateId(),
        name: typeof item.name === 'string' && item.name.length > 0 ? item.name : undefined,
        createdAt: item.createdAt || nowIso(),
        updatedAt: item.updatedAt || item.createdAt || nowIso(),
        request: item.request,
        ...(typeof item.appId === 'string' && item.appId.length > 0 ? { appId: item.appId } : {}),
        ...(item.appGraph && typeof item.appGraph === 'object' ? { appGraph: item.appGraph } : {}),
        ...(item.sourceRefs && typeof item.sourceRefs === 'object' ? { sourceRefs: item.sourceRefs } : {}),
        ...(item.priced && typeof item.priced === 'object' ? { priced: item.priced } : {}),
      });
      if (!item.id) migrated = true;
    } else if (item && typeof item === 'object') {
      // Legacy bare request — wrap it.
      entries.push({
        id: generateId(),
        createdAt: nowIso(),
        updatedAt: nowIso(),
        request: item as R,
      });
      migrated = true;
    }
  }
  return { entries, migrated };
}

// Backend row payload: the StoredEntry minus id (the id doubles as the row
// `name`; `__wrapper__` distinguishes these rows from save-graph rows
// sharing the same product table).
function entryToRowRequest<R>(entry: StoredEntry<R>): Record<string, unknown> {
  return {
    __wrapper__: true,
    ...(entry.name !== undefined ? { name: entry.name } : {}),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    request: entry.request,
    ...(entry.appId !== undefined ? { appId: entry.appId } : {}),
    ...(entry.appGraph !== undefined ? { appGraph: entry.appGraph } : {}),
    ...(entry.sourceRefs !== undefined ? { sourceRefs: entry.sourceRefs } : {}),
    ...(entry.priced !== undefined ? { priced: entry.priced } : {}),
    local_id: entry.id,
  };
}

/** A trade record row → the stored entry (null for rows that are not trade records). */
export function entryFromRow<R>(row: any): StoredEntry<R> | null {
  if (!row || typeof row !== 'object') return null;
  const payload = (row.request ?? {}) as Record<string, any>;
  // Rows without the wrapper marker are save-graph bodies (the
  // by-reference price arm's target) — not trade records.
  if (payload.__wrapper__ !== true) return null;
  return {
    id: payload.local_id ?? row.name,
    name: typeof payload.name === 'string' && payload.name.length > 0 ? payload.name : undefined,
    createdAt: payload.createdAt || row.created_at,
    updatedAt: payload.updatedAt || row.updated_at,
    // Older bond records kept the form fields at the top level.
    request: (payload.request ?? flatForm(payload)) as R,
    ...(typeof payload.appId === 'string' && payload.appId.length > 0 ? { appId: payload.appId } : {}),
    ...(payload.appGraph && typeof payload.appGraph === 'object' ? { appGraph: payload.appGraph } : {}),
    ...(payload.sourceRefs && typeof payload.sourceRefs === 'object' ? { sourceRefs: payload.sourceRefs } : {}),
    ...(payload.priced && typeof payload.priced === 'object' ? { priced: payload.priced } : {}),
    recordUuid: row.id,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRICED_SUFFIX = ' · priced';
const BULK_PAGE = 200;
/** How many trades a store remembers between reads (the editor's trade, the list's last actions). */
const MEMO_SIZE = 64;

function unwrap<T>(result: OrchestratorResult<T>): T {
  return unwrapResult(result);
}

interface RawPage {
  items: any[];
  page?: { has_more?: boolean; total?: unknown };
}

/**
 * A product's trade records, read one at a time from the API.
 *
 * There is no all-rows cache: a 28,000-trade table must not be loaded to open
 * one trade. A trade is found by its local id with a `q` search on the row
 * name (the local id) and an exact match; a server that ignores `q` (no
 * `page.total` in its answer) is scanned page by page instead. Row ids
 * (UUIDs) are read directly. A few recently read trades are remembered.
 */
export function createWrappedStore<R>(opts: WrappedStoreOptions<R>): WrappedStore<R> {
  const { client, deriveName } = opts;
  const memo = new Map<string, StoredEntry<R>>();

  function remember(entry: StoredEntry<R>): StoredEntry<R> {
    memo.delete(entry.id);
    memo.set(entry.id, entry);
    while (memo.size > MEMO_SIZE) memo.delete(memo.keys().next().value as string);
    return entry;
  }

  async function listPage(params: { limit: number; offset: number; q?: string; fields?: 'full' | 'summary' }): Promise<RawPage> {
    return unwrap(await client.list(params)) as RawPage;
  }

  /** Every trade record (bulk only). */
  async function scanAll(onProgress?: (p: BulkProgress) => void, stopAt?: (e: StoredEntry<R>) => boolean): Promise<StoredEntry<R>[]> {
    const out: StoredEntry<R>[] = [];
    let total: number | null = null;
    for (let offset = 0; ; offset += BULK_PAGE) {
      const page = await listPage({ limit: BULK_PAGE, offset });
      if (typeof page.page?.total === 'number') total = page.page.total;
      for (const row of page.items ?? []) {
        const e = entryFromRow<R>(row);
        if (!e) continue;
        out.push(e);
        if (stopAt?.(e)) return out;
      }
      onProgress?.({ done: Math.min(offset + (page.items?.length ?? 0), total ?? Infinity), total });
      if (!page.page?.has_more) break;
    }
    return out;
  }

  async function findByLocalId(id: string): Promise<StoredEntry<R> | null> {
    const page = await listPage({ limit: 50, offset: 0, q: id, fields: 'full' });
    const hit = (page.items ?? []).map(r => entryFromRow<R>(r)).find(e => e?.id === id) ?? null;
    if (hit) return remember(hit);
    // The server answered a search (it counts): the trade is not there.
    if (page.page && 'total' in page.page && page.page.total !== undefined) return null;
    // A server without search returned its first page: scan it all once.
    const all = await scanAll(undefined, e => e.id === id);
    const found = all.find(e => e.id === id) ?? null;
    return found ? remember(found) : null;
  }

  async function getByUuid(uuid: string): Promise<StoredEntry<R> | null> {
    const res = await client.get(uuid);
    if (!res.ok) return null;
    const row = res.data as Record<string, unknown>;
    const entry = entryFromRow<R>(row);
    if (entry) return remember(entry);
    // A priced row: its name says which trade record it belongs to.
    const name = typeof row.name === 'string' ? row.name : '';
    if (name.endsWith(PRICED_SUFFIX)) return findByLocalId(name.slice(0, -PRICED_SUFFIX.length));
    return null;
  }

  async function findDeleted(id: string): Promise<DeletedStoredEntry<R> | null> {
    const isUuid = UUID_RE.test(id);
    // The row name is the local id, so `q` finds the record; a row id is
    // matched on the page of the most recently deleted rows.
    const res = await client.list({ limit: 50, offset: 0, deleted: 'only', fields: 'full', ...(isUuid ? { sort: '-updated_at' } : { q: id }) });
    if (!res.ok) return null;
    for (const row of ((res.data as RawPage).items ?? []) as Array<Record<string, unknown>>) {
      const entry = entryFromRow<R>(row);
      if (!entry || (entry.id !== id && entry.recordUuid !== id)) continue;
      return { entry, deletedAt: typeof row.deleted_at === 'string' ? row.deleted_at : null };
    }
    return null;
  }

  async function getById(id: string): Promise<StoredEntry<R> | null> {
    const known = memo.get(id);
    if (known) return known;
    const byName = await findByLocalId(id);
    if (byName) return byName;
    return UUID_RE.test(id) ? getByUuid(id) : null;
  }

  async function writeEntry(entry: StoredEntry<R>, existingUuid: string | undefined, changeReason?: string): Promise<StoredEntry<R>> {
    // recordUuid is read-only bookkeeping, never written back.
    const { recordUuid: _ru, ...plain } = entry;
    const body = { name: plain.id, request: entryToRowRequest(plain) };
    const mutate = changeReason ? { changeReason } : undefined;
    const res = existingUuid ? await client.patch(existingUuid, body, mutate) : await client.create(body, mutate);
    if (!res.ok) {
      const err = new Error(res.envelope.error) as Error & { code?: string };
      err.code = res.envelope.code;
      throw err;
    }
    const saved = entryFromRow<R>(res.data) ?? { ...entry, recordUuid: (res.data as { id?: string })?.id ?? existingUuid };
    return remember(saved);
  }

  async function deleteIds(uuids: string[], onProgress?: (p: BulkProgress) => void): Promise<void> {
    let done = 0;
    for (const uuid of uuids) {
      unwrap(await client.delete(uuid));
      done += 1;
      onProgress?.({ done, total: uuids.length });
    }
  }

  return {
    async getAll(o) {
      // Reads never write: a list / count view must not create entity
      // versions (it used to re-save embedded inflation indices).
      return scanAll(o?.onProgress);
    },

    getById,

    getByUuid,

    findDeleted,

    async getRequestById(id: string) {
      const entry = await getById(id);
      return entry?.request ?? null;
    },

    async save(request: R, options?: SaveOptions) {
      const now = nowIso();
      const incomingId = options?.id;
      const incomingName = options?.name?.trim() || undefined;
      const existing = incomingId ? await getById(incomingId) : null;

      // Server-id bridge: an explicit option stamps/overwrites; otherwise the
      // existing value is preserved across re-saves (additive — never cleared
      // implicitly).
      const nextAppId = options?.appId !== undefined ? options.appId : undefined;
      const nextAppGraph = options?.appGraph !== undefined ? options.appGraph : undefined;
      const nextSourceRefs = options?.sourceRefs !== undefined ? options.sourceRefs : undefined;
      const nextPriced = options?.priced !== undefined ? options.priced : undefined;

      const next: StoredEntry<R> = existing
        ? {
            id: existing.id,
            name: incomingName !== undefined ? incomingName : existing.name,
            createdAt: existing.createdAt || now,
            updatedAt: now,
            request,
            ...((nextAppId ?? existing.appId) !== undefined ? { appId: nextAppId ?? existing.appId } : {}),
            ...((nextAppGraph ?? existing.appGraph) !== undefined
              ? { appGraph: nextAppGraph ?? existing.appGraph }
              : {}),
            ...((nextSourceRefs ?? existing.sourceRefs) !== undefined
              ? { sourceRefs: nextSourceRefs ?? existing.sourceRefs }
              : {}),
            ...((nextPriced ?? existing.priced) !== undefined ? { priced: nextPriced ?? existing.priced } : {}),
          }
        : {
            id: incomingId || generateId(),
            name: incomingName,
            createdAt: now,
            updatedAt: now,
            request,
            ...(nextAppId !== undefined ? { appId: nextAppId } : {}),
            ...(nextAppGraph !== undefined ? { appGraph: nextAppGraph } : {}),
            ...(nextSourceRefs !== undefined ? { sourceRefs: nextSourceRefs } : {}),
            ...(nextPriced !== undefined ? { priced: nextPriced } : {}),
          };

      const saved = await writeEntry(next, existing?.recordUuid, options?.changeReason);
      return saved.id;
    },

    async delete(id: string) {
      const entry = await getById(id);
      if (entry?.recordUuid) unwrap(await client.delete(entry.recordUuid));
      memo.delete(id);
    },

    async clear(o) {
      // Ids first, then deletes: deleting while paging would skip rows.
      const all = await scanAll();
      memo.clear();
      await deleteIds(all.map(e => e.recordUuid).filter((u): u is string => !!u), o?.onProgress);
    },

    async replaceAll(items) {
      const { entries } = normaliseInto<R>(items);
      await this.clear();
      for (const entry of entries) {
        await writeEntry(entry, undefined);
      }
    },

    deriveName,

    client,

    invalidate(id?: string) {
      if (id === undefined) memo.clear();
      else memo.delete(id);
    },

    async exportJson() {
      const entries = await scanAll();
      return JSON.stringify(entries, null, 2);
    },

    async importJson(text: string) {
      const data = JSON.parse(text);
      const { entries } = normaliseInto<R>(data);
      if (entries.length === 0) throw new Error('No entries found in import file');
      for (const entry of entries) {
        const existing = await getById(entry.id);
        await writeEntry(existing ? { ...entry, id: existing.id } : entry, existing?.recordUuid);
      }
      return entries;
    },
  };
}

// Helper used by storage modules that need to emit a one-line filename
// for a downloaded JSON file. Centralised so call sites don't repeat
// the date suffix pattern.
export function downloadJson(filename: string, payload: unknown) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
