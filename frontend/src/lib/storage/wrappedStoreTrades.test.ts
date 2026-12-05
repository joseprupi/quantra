import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory product and reference tables with soft delete + restore.
interface Row { id: string; name: string; request?: unknown; body?: unknown; deleted: boolean }
function table() {
  const rows = new Map<string, Row>();
  let seq = 0;
  const ok = <T,>(data: T) => ({ ok: true as const, data, duration_ms: 0 });
  const fail = (status: number, code: string, error: string) => ({ ok: false as const, httpStatus: status, envelope: { code, error }, duration_ms: 0 });
  const live = () => Array.from(rows.values()).filter(r => !r.deleted);
  const client = {
    rows: rows as Map<string, Row>,
    failCreate: null as null | string,
    async create(body: any) {
      if (client.failCreate) return fail(409, 'name_conflict', client.failCreate);
      if (live().some(r => r.name === body.name)) return fail(409, 'name_conflict', `name ${body.name} taken`);
      const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
      const row: Row = { ...body, id, deleted: false, created_at: 't', updated_at: 't' } as Row;
      rows.set(id, row);
      return ok(row);
    },
    async list(p?: { deleted?: string; q?: string }) {
      if (p?.deleted !== 'only') return ok({ items: live(), page: { has_more: false } });
      const q = (p.q ?? '').toLowerCase();
      const gone = Array.from(rows.values()).filter(r => r.deleted && (!q || r.name.toLowerCase().includes(q)));
      return ok({ items: gone.map(r => ({ ...r, deleted_at: '2026-12-01T10:00:00Z' })), page: { has_more: false } });
    },
    async get(id: string) { const r = rows.get(id); return r && !r.deleted ? ok(r) : fail(404, 'not_found', 'not found'); },
    async patch(id: string, body: any) {
      const r = rows.get(id);
      if (!r || r.deleted) return fail(404, 'not_found', 'not found');
      const next = { ...r, ...body };
      rows.set(id, next);
      return ok(next);
    },
    async delete(id: string) {
      const r = rows.get(id);
      if (r) r.deleted = true;
      // The backend removes the priced row with its trade record.
      const appId = (r?.request as any)?.appId;
      if (appId && rows.get(appId)) rows.get(appId)!.deleted = true;
      return ok(undefined);
    },
    async restore(id: string) { const r = rows.get(id); if (r) r.deleted = false; return ok(r); },
  };
  return client;
}

const { product, credit } = vi.hoisted(() => ({
  product: { t: null as unknown as ReturnType<typeof table> },
  credit: { t: null as unknown as ReturnType<typeof table> },
}));
vi.mock('../api/crud', () => ({
  get creditCurves() { return credit.t; },
  volSurfaces: {},
  swaptionModels: {},
  indices: {},
  curves: {},
}));

import { createWrappedStore } from './wrappedStore';
import {
  deleteTrade,
  duplicateTrade,
  exportTrades,
  importTrades,
  newTradeId,
  ownedPlaceholder,
  restoreDeletedTrade,
  restoreTradeByUuid,
  saveTrade,
} from './wrappedStoreTrades';

interface Form { rate: number }

const requestOf = (id: string) => (product.t.rows.get(id) as { request?: unknown } | undefined)?.request;

function makeStore() {
  return createWrappedStore<Form>({ storageKey: 'test', client: product.t, deriveName: f => `trade ${f.rate}` });
}

const pricedOf = (rate: number) => ({ fixed_rate: rate, pricing: { curves: [{ id: 'curve-uuid' }] } });

describe('trade lifecycle', () => {
  beforeEach(() => {
    product.t = table();
    credit.t = table();
  });

  it('a save writes the priced row and the trade record only, and references the curve by id', async () => {
    const store = makeStore();
    const id = newTradeId();
    const res = await saveTrade(store, { recordId: id, name: 'A', form: { rate: 1 }, priced: pricedOf(0.01), pricedIdKey: 'swapId' });
    expect(res.ok).toBe(true);
    expect(product.t.rows.size).toBe(2);
    expect(credit.t.rows.size).toBe(0);
    const entry = await store.getById(id);
    expect(entry?.appId).toBeTruthy();
    expect(requestOf(entry!.appId!)).toEqual(pricedOf(0.01));
    expect(entry?.priced).toEqual(pricedOf(0.01));
  });

  it('two trades may share a display name', async () => {
    const store = makeStore();
    const a = await saveTrade(store, { recordId: newTradeId(), name: 'Same', form: { rate: 1 }, priced: pricedOf(0.01), pricedIdKey: 'swapId' });
    const b = await saveTrade(store, { recordId: newTradeId(), name: 'Same', form: { rate: 2 }, priced: pricedOf(0.02), pricedIdKey: 'swapId' });
    expect(a.ok && b.ok).toBe(true);
    expect((await store.getAll()).length).toBe(2);
  });

  it('a re-save patches the same rows (no new list entry)', async () => {
    const store = makeStore();
    const id = newTradeId();
    await saveTrade(store, { recordId: id, name: 'A', form: { rate: 1 }, priced: pricedOf(0.01), pricedIdKey: 'swapId' });
    await saveTrade(store, { recordId: id, name: 'A2', form: { rate: 2 }, priced: pricedOf(0.02), pricedIdKey: 'swapId' });
    expect(product.t.rows.size).toBe(2);
    const entry = await store.getById(id);
    expect(entry?.name).toBe('A2');
    expect(requestOf(entry!.appId!)).toEqual(pricedOf(0.02));
  });

  it('an inline input becomes a trade-owned row whose id replaces the placeholder', async () => {
    const store = makeStore();
    const id = newTradeId();
    const res = await saveTrade(store, {
      recordId: id,
      name: 'CDS',
      form: { rate: 1 },
      priced: { pricing: { credit_curve_id: ownedPlaceholder('credit') } },
      owned: [{ role: 'credit', kind: 'credit_curve', body: { source: 'flat', recovery_rate: 0.4 } }],
      pricedIdKey: 'cdsId',
    });
    expect(res.ok).toBe(true);
    const [owned] = Array.from(credit.t.rows.values());
    expect(owned.name).toMatch(/owned by a trade/);
    const entry = await store.getById(id);
    expect((entry!.priced as any).pricing.credit_curve_id).toBe(owned.id);
  });

  it('a failed save leaves nothing listed and removes what it created', async () => {
    const store = makeStore();
    const id = newTradeId();
    product.t.failCreate = 'refused';
    const res = await saveTrade(store, {
      recordId: id,
      name: 'X',
      form: { rate: 1 },
      priced: { pricing: { credit_curve_id: ownedPlaceholder('credit') } },
      owned: [{ role: 'credit', kind: 'credit_curve', body: {} }],
      pricedIdKey: 'cdsId',
    });
    expect(res.ok).toBe(false);
    expect(await store.getAll()).toEqual([]);
    expect(Array.from(credit.t.rows.values()).every(r => r.deleted)).toBe(true);
  });

  it('a duplicate gets its own priced row and owned rows; editing it leaves the original alone', async () => {
    const store = makeStore();
    const id = newTradeId();
    await saveTrade(store, {
      recordId: id,
      name: 'Orig',
      form: { rate: 1 },
      priced: { pricing: { credit_curve_id: ownedPlaceholder('credit') } },
      owned: [{ role: 'credit', kind: 'credit_curve', body: { source: 'flat' } }],
      pricedIdKey: 'cdsId',
    });
    const dup = await duplicateTrade(store, id, 'cdsId');
    expect(dup.ok).toBe(true);
    const orig = await store.getById(id);
    const copy = dup.ok ? dup.entry : null;
    expect(copy!.appId).not.toBe(orig!.appId);
    expect((copy!.priced as any).pricing.credit_curve_id).not.toBe((orig!.priced as any).pricing.credit_curve_id);
    await saveTrade(store, { recordId: copy!.id, name: 'Copy', form: { rate: 9 }, priced: { pricing: {} }, pricedIdKey: 'cdsId' });
    expect(requestOf(orig!.appId!)).toEqual(orig!.priced);
  });

  it('a record sharing its priced row with another (older duplicate) gets a priced row of its own on save', async () => {
    const store = makeStore();
    const a = newTradeId();
    await saveTrade(store, { recordId: a, name: 'A', form: { rate: 1 }, priced: pricedOf(0.01), pricedIdKey: 'bondId' });
    const shared = (await store.getById(a))!.appId!;
    const b = newTradeId();
    await store.save({ rate: 1 }, { id: b, name: 'B', appId: shared, appGraph: { bondId: shared } });
    await saveTrade(store, { recordId: b, name: 'B', form: { rate: 7 }, priced: pricedOf(0.07), pricedIdKey: 'bondId' });
    expect((await store.getById(b))!.appId).not.toBe(shared);
    expect(requestOf(shared)).toEqual(pricedOf(0.01));
  });

  it('delete removes the trade and its owned rows; restore brings all back', async () => {
    const store = makeStore();
    const id = newTradeId();
    await saveTrade(store, {
      recordId: id,
      name: 'D',
      form: { rate: 1 },
      priced: { pricing: { credit_curve_id: ownedPlaceholder('credit') } },
      owned: [{ role: 'credit', kind: 'credit_curve', body: {} }],
      pricedIdKey: 'cdsId',
    });
    const pricedId = (await store.getById(id))!.appId!;
    const gone = await deleteTrade(store, id);
    expect(await store.getById(id)).toBeNull();
    expect(Array.from(credit.t.rows.values()).every(r => r.deleted)).toBe(true);
    expect(await restoreDeletedTrade(store, gone!)).toBeNull();
    expect(await store.getById(id)).not.toBeNull();
    expect((await product.t.get(pricedId)).ok).toBe(true);
    expect(Array.from(credit.t.rows.values()).every(r => !r.deleted)).toBe(true);
  });

  it('a deleted trade is found by its address (local id or row id) and restored from it', async () => {
    const store = makeStore();
    const id = newTradeId();
    await saveTrade(store, { recordId: id, name: 'Gone', form: { rate: 3 }, priced: pricedOf(0.03), pricedIdKey: 'swapId' });
    const uuid = (await store.getById(id))!.recordUuid!;
    expect(await store.findDeleted!(id)).toBeNull();
    await deleteTrade(store, id);
    expect(await store.getById(id)).toBeNull();
    const byLocal = await store.findDeleted!(id);
    expect(byLocal?.entry.name).toBe('Gone');
    expect(byLocal?.entry.recordUuid).toBe(uuid);
    expect(byLocal?.deletedAt).toBe('2026-12-01T10:00:00Z');
    expect((await store.findDeleted!(uuid))?.entry.id).toBe(id);
    expect(await store.findDeleted!(newTradeId())).toBeNull();
    expect(await restoreTradeByUuid(store, uuid)).toBeNull();
    expect((await store.getById(id))?.request).toEqual({ rate: 3 });
    expect(await store.findDeleted!(id)).toBeNull();
  });

  it('export keeps names and priced requests; import always adds new trades', async () => {
    const store = makeStore();
    await saveTrade(store, { recordId: newTradeId(), name: 'E', form: { rate: 3 }, priced: pricedOf(0.03), pricedIdKey: 'swapId' });
    const file = await exportTrades(store, 'ir-swaps');
    expect(file.trades[0]).toMatchObject({ name: 'E', form: { rate: 3 }, priced: pricedOf(0.03) });
    const res = await importTrades(store, 'swapId', JSON.parse(JSON.stringify(file)));
    expect(res).toEqual({ imported: 1, errors: [] });
    const all = await store.getAll();
    expect(all.map(e => e.name).sort()).toEqual(['E', 'E']);
    expect(new Set(all.map(e => e.appId)).size).toBe(2);
  });
});
