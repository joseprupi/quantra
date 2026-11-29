/**
 * Trade lifecycle shared by the seven product pages: save, duplicate,
 * delete + restore, export and import.
 *
 * A saved trade is two rows in the product's own table:
 *
 * - the **trade record** (the list row, `request.__wrapper__ = true`): the
 *   display name, the form the page edits, and the request it priced;
 * - the **priced row** (`appId`): the request `POST /v1/price/<product>`
 *   loads when the trade is priced by id.
 *
 * Rules that keep the screen and the price in agreement:
 *
 * - A save never creates a reference entity by name. Curves, credit curves,
 *   surfaces, models and indices the user selected are referenced by id inside
 *   the priced request. Only inputs that exist nowhere else (an inline credit
 *   curve, an index that is not saved) become **trade-owned rows** with a
 *   generated name (see `tradeOwnedName`), deleted with the trade.
 * - The priced row is named after the trade record id, never the display
 *   name, so two trades may share a display name.
 * - Order: trade-owned rows → priced row → trade record. When a step fails,
 *   what this save created is deleted again and a re-saved priced row is put
 *   back, so the list never shows a half-saved trade and the record id the
 *   page reserved stays valid for a retry.
 */

import { generateId } from './dataStore';
import type { NamedCrudClient } from '../api/crud';
import * as crud from '../api/crud';
import type { ApiErrorEnvelope, OrchestratorResult } from '../api/types';
import { pricedRowName, tradeOwnedName } from '../api/saveGraphNaming';
import type { StoredEntry, StoredSourceRefs, WrappedStore } from './wrappedStore';

/** Entity tables a trade can own a row in. */
export type OwnedKind = 'credit_curve' | 'vol_surface' | 'swaption_model' | 'index' | 'curve';

export interface OwnedRef {
  kind: OwnedKind;
  id: string;
}

/** One trade-owned row the priced request needs (an input that exists nowhere else). */
export interface OwnedEntitySpec {
  /** Stable key within the trade (e.g. `credit`, `vol`, `index`). */
  role: string;
  kind: OwnedKind;
  /** Create body WITHOUT `name` (the name is generated). */
  body: Record<string, unknown>;
}

/** Placeholder inside a priced request, replaced by the owned row's id on save. */
export function ownedPlaceholder(role: string): string {
  return `$owned:${role}`;
}

export interface SaveTradeInput<R> {
  /** The trade record id (route key). Reserve it with `newTradeId()` on a new trade. */
  recordId: string;
  name: string;
  /** The page's form request (what the editor re-opens). */
  form: R;
  /** The request for the priced row; may hold `ownedPlaceholder(role)` strings. */
  priced: Record<string, unknown>;
  owned?: OwnedEntitySpec[];
  sourceRefs?: StoredSourceRefs;
  /** Key under which `appGraph` names the priced row id (`swapId`, `cdsId`, …). */
  pricedIdKey: string;
  changeReason?: string;
}

export type TradeSaveResult<R> =
  | { ok: true; entry: StoredEntry<R>; pricedId: string }
  | { ok: false; message: string; code: string; stage: string; envelope?: ApiErrorEnvelope };

function ownedClient(kind: OwnedKind): NamedCrudClient<any, any, any, any> {
  switch (kind) {
    case 'credit_curve': return crud.creditCurves;
    case 'vol_surface': return crud.volSurfaces;
    case 'swaption_model': return crud.swaptionModels;
    case 'index': return crud.indices;
    default: return crud.curves;
  }
}

/** A fresh trade record id (reserved by a new editor before its first save). */
export function newTradeId(): string {
  return generateId();
}

function fail<R>(stage: string, res: Extract<OrchestratorResult<unknown>, { ok: false }>): TradeSaveResult<R> {
  return {
    ok: false,
    stage,
    code: res.envelope.code,
    message: res.envelope.error,
    envelope: res.envelope,
  };
}

function ownedOf(entry: StoredEntry<unknown> | null | undefined): Record<string, OwnedRef> {
  const raw = (entry?.appGraph as Record<string, unknown> | undefined)?.owned;
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, OwnedRef> = {};
  for (const [role, ref] of Object.entries(raw as Record<string, unknown>)) {
    const r = ref as Partial<OwnedRef>;
    if (r && typeof r.id === 'string' && typeof r.kind === 'string') out[role] = { kind: r.kind as OwnedKind, id: r.id };
  }
  return out;
}

/** Replace `ownedPlaceholder(role)` strings anywhere in `value`. */
function substitute(value: unknown, ids: Record<string, string>): unknown {
  if (typeof value === 'string' && value.startsWith('$owned:')) {
    const role = value.slice('$owned:'.length);
    return ids[role] ?? value;
  }
  if (Array.isArray(value)) return value.map(v => substitute(v, ids));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = substitute(v, ids);
    return out;
  }
  return value;
}

/** Replace every occurrence of an old id string by a new one (deep). */
function replaceIds(value: unknown, map: Record<string, string>): unknown {
  if (typeof value === 'string') return map[value] ?? value;
  if (Array.isArray(value)) return value.map(v => replaceIds(v, map));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = replaceIds(v, map);
    return out;
  }
  return value;
}

/**
 * True when the priced row belongs to another trade record. A priced row is
 * named after its record (`<record id> · priced`); a record made by an old
 * Duplicate points at the original's priced row, whose name says so. One read
 * of the priced row; no list of every trade.
 */
async function pricedRowOfAnother<R>(store: WrappedStore<R>, recordId: string, pricedId: string): Promise<boolean> {
  const res = await store.client.get(pricedId);
  if (!res.ok) return false;
  const name = (res.data as { name?: unknown })?.name;
  const owner = typeof name === 'string' && name.endsWith(' · priced') ? name.slice(0, -' · priced'.length) : null;
  return owner !== null && owner !== recordId;
}

/**
 * Save a trade (create or update). See the module comment for the order and
 * the rollback. Never throws for a backend refusal; returns `{ok:false}` with
 * the backend's message and the stage that failed.
 */
export async function saveTrade<R>(store: WrappedStore<R>, input: SaveTradeInput<R>): Promise<TradeSaveResult<R>> {
  const existing = await store.getById(input.recordId);
  const client = store.client;
  const opts = input.changeReason ? { changeReason: input.changeReason } : undefined;

  // A record created before this model may share its priced row with a copy
  // made by an old Duplicate: it then gets a priced row of its own.
  let priorPricedId = existing?.appId;
  if (priorPricedId && (await pricedRowOfAnother(store, input.recordId, priorPricedId))) priorPricedId = undefined;
  const priorOwned = ownedOf(existing);

  const createdOwned: OwnedRef[] = [];
  const ownedIds: Record<string, string> = {};
  const nextOwned: Record<string, OwnedRef> = {};

  const rollback = async (createdPricedId?: string) => {
    for (const ref of createdOwned) await ownedClient(ref.kind).delete(ref.id);
    if (createdPricedId) await client.delete(createdPricedId);
  };

  // 1. Trade-owned rows. Kinds with a JSON `body` carry an owner marker so
  //    lists and pickers hide them (the generated name says the same).
  const ownerMarker = { kind: 'trade', id: input.recordId };
  const withOwner = (spec: OwnedEntitySpec): OwnedEntitySpec =>
    spec.kind === 'credit_curve' || spec.kind === 'index' || spec.kind === 'curve'
      ? { ...spec, body: { ...spec.body, body: { ...((spec.body.body as Record<string, unknown> | undefined) ?? {}), owner: ownerMarker } } }
      : spec;
  for (const rawSpec of input.owned ?? []) {
    const spec = withOwner(rawSpec);
    const prior = priorOwned[spec.role];
    const kindClient = ownedClient(spec.kind);
    if (prior && prior.kind === spec.kind) {
      const res = await kindClient.patch(prior.id, spec.body, opts);
      if (res.ok) {
        ownedIds[spec.role] = prior.id;
        nextOwned[spec.role] = prior;
        continue;
      }
      if (res.httpStatus !== 404) {
        await rollback();
        return fail(`${spec.kind}`, res);
      }
    }
    const res = await kindClient.create({ ...spec.body, name: tradeOwnedName(input.name, spec.role) }, opts);
    if (!res.ok) {
      await rollback();
      return fail(`${spec.kind}`, res);
    }
    const ref = { kind: spec.kind, id: String((res.data as { id: string }).id) };
    createdOwned.push(ref);
    ownedIds[spec.role] = ref.id;
    nextOwned[spec.role] = ref;
  }

  // 2. Priced row.
  const priced = substitute(input.priced, ownedIds) as Record<string, unknown>;
  let pricedId = priorPricedId;
  let createdPricedId: string | undefined;
  if (pricedId) {
    const res = await client.patch(pricedId, { request: priced }, opts);
    if (!res.ok) {
      if (res.httpStatus !== 404) {
        await rollback();
        return fail('priced', res);
      }
      pricedId = undefined;
    }
  }
  if (!pricedId) {
    const res = await client.create({ name: pricedRowName(input.recordId), request: priced }, opts);
    if (!res.ok) {
      await rollback();
      return fail('priced', res);
    }
    pricedId = String((res.data as { id: string }).id);
    createdPricedId = pricedId;
  }

  // 3. Trade record.
  const appGraph: Record<string, unknown> = {
    [input.pricedIdKey]: pricedId,
    owned: nextOwned,
  };
  try {
    await store.save(input.form, {
      id: input.recordId,
      name: input.name,
      appId: pricedId,
      appGraph,
      priced,
      ...(input.sourceRefs ? { sourceRefs: input.sourceRefs } : {}),
      ...(input.changeReason ? { changeReason: input.changeReason } : {}),
    });
  } catch (err) {
    // Put the priced row back the way it was (or remove the one we made).
    if (createdPricedId) {
      await rollback(createdPricedId);
    } else {
      await rollback();
      if (existing?.priced && pricedId) await client.patch(pricedId, { request: existing.priced });
    }
    const e = err as Error & { code?: string };
    return { ok: false, stage: 'record', code: e.code ?? 'save_failed', message: e.message };
  }

  // 4. Owned rows the trade no longer needs.
  for (const [role, ref] of Object.entries(priorOwned)) {
    if (!nextOwned[role] || nextOwned[role].id !== ref.id) await ownedClient(ref.kind).delete(ref.id);
  }

  const entry = (await store.getById(input.recordId)) as StoredEntry<R>;
  return { ok: true, entry, pricedId };
}

/** The priced request of a saved trade (stored on the record, else read from the priced row). */
export async function loadPricedRequest<R>(store: WrappedStore<R>, entry: StoredEntry<R>): Promise<Record<string, unknown> | null> {
  if (entry.priced) return entry.priced;
  if (!entry.appId) return null;
  const res = await store.client.get(entry.appId);
  if (!res.ok) return null;
  const req = (res.data as { request?: unknown }).request;
  return req && typeof req === 'object' ? (req as Record<string, unknown>) : null;
}

async function cloneOwned(owned: Record<string, OwnedRef>, name: string): Promise<{ owned: Record<string, OwnedRef>; idMap: Record<string, string> } | { error: string }> {
  const out: Record<string, OwnedRef> = {};
  const idMap: Record<string, string> = {};
  for (const [role, ref] of Object.entries(owned)) {
    const c = ownedClient(ref.kind);
    const got = await c.get(ref.id);
    if (!got.ok) return { error: got.envelope.error };
    const { id: _id, name: _name, owner_uid: _o, created_at: _c, updated_at: _u, deleted_at: _d, version: _v, ...body } =
      got.data as Record<string, unknown>;
    const made = await c.create({ ...body, name: tradeOwnedName(name, role) });
    if (!made.ok) return { error: made.envelope.error };
    const newId = String((made.data as { id: string }).id);
    out[role] = { kind: ref.kind, id: newId };
    idMap[ref.id] = newId;
  }
  return { owned: out, idMap };
}

/**
 * Duplicate a trade: a new record with the same form and a priced row of its
 * own (trade-owned rows are cloned). Nothing links the copy to the original.
 */
export async function duplicateTrade<R>(
  store: WrappedStore<R>,
  recordId: string,
  pricedIdKey: string,
  name?: string,
): Promise<TradeSaveResult<R>> {
  const source = await store.getById(recordId);
  if (!source) return { ok: false, stage: 'record', code: 'not_found', message: 'Trade not found' };
  const copyName = name ?? `${source.name || store.deriveName(source.request)} (copy)`;
  const priced = await loadPricedRequest(store, source);
  const newId = newTradeId();
  if (!priced) {
    // Never priced by id: copy the form only.
    await store.save(source.request, { id: newId, name: copyName });
    return { ok: true, entry: (await store.getById(newId)) as StoredEntry<R>, pricedId: '' };
  }
  const cloned = await cloneOwned(ownedOf(source), copyName);
  if ('error' in cloned) return { ok: false, stage: 'owned', code: 'copy_failed', message: cloned.error };
  const pricedCopy = replaceIds(priced, cloned.idMap) as Record<string, unknown>;
  const res = await store.client.create({ name: pricedRowName(newId), request: pricedCopy });
  if (!res.ok) {
    for (const ref of Object.values(cloned.owned)) await ownedClient(ref.kind).delete(ref.id);
    return fail('priced', res);
  }
  const pricedId = String((res.data as { id: string }).id);
  try {
    await store.save(source.request, {
      id: newId,
      name: copyName,
      appId: pricedId,
      appGraph: { [pricedIdKey]: pricedId, owned: cloned.owned },
      priced: pricedCopy,
      ...(source.sourceRefs ? { sourceRefs: source.sourceRefs } : {}),
    });
  } catch (err) {
    await store.client.delete(pricedId);
    for (const ref of Object.values(cloned.owned)) await ownedClient(ref.kind).delete(ref.id);
    return { ok: false, stage: 'record', code: 'save_failed', message: (err as Error).message };
  }
  return { ok: true, entry: (await store.getById(newId)) as StoredEntry<R>, pricedId };
}

/** What `restoreDeletedTrade` needs to bring a deleted trade back. */
export interface DeletedTrade {
  recordId: string;
  recordUuid?: string;
  pricedId?: string;
  owned: OwnedRef[];
  name: string;
}

/** Delete a trade: the record (the backend removes its priced row with it) and its trade-owned rows. */
export async function deleteTrade<R>(store: WrappedStore<R>, recordId: string): Promise<DeletedTrade | null> {
  const entry = await store.getById(recordId);
  if (!entry) return null;
  const owned = Object.values(ownedOf(entry));
  await store.delete(recordId);
  for (const ref of owned) await ownedClient(ref.kind).delete(ref.id);
  return {
    recordId,
    recordUuid: entry.recordUuid,
    pricedId: entry.appId,
    owned,
    name: entry.name || store.deriveName(entry.request),
  };
}

/** Undo `deleteTrade`. Returns an error message, or null on success. */
export async function restoreDeletedTrade<R>(store: WrappedStore<R>, deleted: DeletedTrade): Promise<string | null> {
  if (!deleted.recordUuid) return 'This trade cannot be restored.';
  const res = await store.client.restore(deleted.recordUuid);
  if (!res.ok) return res.envelope.error;
  // The backend may already restore the priced row with the record; a second
  // restore of a live row is harmless.
  if (deleted.pricedId) await store.client.restore(deleted.pricedId);
  for (const ref of deleted.owned) await ownedClient(ref.kind).restore(ref.id);
  store.invalidate(deleted.recordId);
  return null;
}

/**
 * Restore a deleted trade from its record row id alone (the "Recently
 * deleted" list): the record, its priced row and the rows it owns.
 * Returns an error message, or null on success.
 */
export async function restoreTradeByUuid<R>(store: WrappedStore<R>, recordUuid: string): Promise<string | null> {
  const res = await store.client.restore(recordUuid);
  if (!res.ok) return res.envelope.error;
  const entry = await store.getByUuid(recordUuid);
  if (!entry) return null;
  if (entry.appId) await store.client.restore(entry.appId);
  for (const ref of Object.values(ownedOf(entry))) await ownedClient(ref.kind).restore(ref.id);
  store.invalidate(entry.id);
  return null;
}

/** File format of a trade export (one product). */
export interface TradeExportFile<R> {
  format: 'quantra-trades';
  version: 1;
  product: string;
  trades: Array<{
    name: string;
    form: R;
    priced?: Record<string, unknown>;
    owned?: Array<{ role: string; kind: OwnedKind; id: string; body: Record<string, unknown> }>;
    sourceRefs?: StoredSourceRefs;
  }>;
}

/**
 * Export trades with their name, form, priced request and trade-owned rows:
 * the given ids (one read each), or every trade of the table (read page by
 * page, `onProgress` per trade written).
 */
export async function exportTrades<R>(
  store: WrappedStore<R>,
  product: string,
  ids?: string[],
  onProgress?: (p: { done: number; total: number | null }) => void,
): Promise<TradeExportFile<R>> {
  let entries: StoredEntry<R>[];
  if (ids) {
    entries = [];
    for (const id of ids) {
      const e = await store.getById(id);
      if (e) entries.push(e);
    }
  } else {
    entries = await store.getAll();
  }
  const trades: TradeExportFile<R>['trades'] = [];
  for (const e of entries) {
    onProgress?.({ done: trades.length, total: entries.length });
    const owned: NonNullable<TradeExportFile<R>['trades'][number]['owned']> = [];
    for (const [role, ref] of Object.entries(ownedOf(e))) {
      const got = await ownedClient(ref.kind).get(ref.id);
      if (!got.ok) continue;
      const { id: _id, name: _n, owner_uid: _o, created_at: _c, updated_at: _u, deleted_at: _d, version: _v, ...body } =
        got.data as Record<string, unknown>;
      owned.push({ role, kind: ref.kind, id: ref.id, body });
    }
    const priced = await loadPricedRequest(store, e);
    trades.push({
      name: e.name || store.deriveName(e.request),
      form: e.request,
      ...(priced ? { priced } : {}),
      ...(owned.length ? { owned } : {}),
      ...(e.sourceRefs ? { sourceRefs: e.sourceRefs } : {}),
    });
  }
  return { format: 'quantra-trades', version: 1, product, trades };
}

/**
 * Import trades. Every imported trade is ADDED as a new trade (never
 * overwrites one with the same id). Accepts the export format above and, for
 * older files, a list of trade records or bare form requests.
 */
export async function importTrades<R>(
  store: WrappedStore<R>,
  pricedIdKey: string,
  data: unknown,
): Promise<{ imported: number; errors: string[] }> {
  const errors: string[] = [];
  let imported = 0;
  type Item = { name?: string; form: R; priced?: Record<string, unknown>; owned?: Array<{ role: string; kind: OwnedKind; id?: string; body: Record<string, unknown> }>; sourceRefs?: StoredSourceRefs };
  const items: Item[] = [];
  if (data && typeof data === 'object' && (data as { format?: string }).format === 'quantra-trades') {
    for (const t of (data as TradeExportFile<R>).trades ?? []) items.push(t);
  } else if (Array.isArray(data)) {
    for (const raw of data) {
      if (raw && typeof raw === 'object' && 'request' in (raw as object)) {
        const e = raw as StoredEntry<R>;
        items.push({ name: e.name, form: e.request, priced: e.priced });
      } else if (raw && typeof raw === 'object') {
        items.push({ form: raw as R });
      }
    }
  } else {
    throw new Error('No trades found in the import file');
  }
  if (items.length === 0) throw new Error('No trades found in the import file');
  for (const item of items) {
    const name = item.name || store.deriveName(item.form);
    if (!item.priced) {
      await store.save(item.form, { id: newTradeId(), name });
      imported += 1;
      continue;
    }
    // Owned rows travel by body; ids inside the priced request are remapped.
    const owned: OwnedEntitySpec[] = [];
    let priced = item.priced;
    for (const o of item.owned ?? []) {
      owned.push({ role: o.role, kind: o.kind, body: o.body });
      if (o.id) priced = replaceIds(priced, { [o.id]: ownedPlaceholder(o.role) }) as Record<string, unknown>;
    }
    const res = await saveTrade(store, {
      recordId: newTradeId(),
      name,
      form: item.form,
      priced,
      owned,
      sourceRefs: item.sourceRefs,
      pricedIdKey,
    });
    if (res.ok) imported += 1;
    else errors.push(`${name}: ${res.message}`);
  }
  return { imported, errors };
}
