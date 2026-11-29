import { beforeEach, describe, expect, it } from 'vitest';

import { createWrappedStore } from './wrappedStore';
import { makeFakeCrudClient } from './fakeCrudClient';

interface Req {
  v: number;
}

const KEY = 'quantra_test_wrapped';

function makeStore() {
  // Backend-backed: each store instance gets a fresh in-memory
  // fake of the product CRUD client.
  return createWrappedStore<Req>({
    storageKey: KEY,
    client: makeFakeCrudClient(),
    deriveName: (r) => `req-${r.v}`,
  });
}

describe('wrappedStore — appId/appGraph bridge (additive)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('stamps appId + appGraph on save without touching the local id/request', async () => {
    const store = makeStore();
    const id = await store.save({ v: 1 }, { name: 'first' });
    const stamped = await store.save(
      { v: 2 },
      { id, appId: 'swap-uuid', appGraph: { swapId: 'swap-uuid', curveSetId: 'cs' } },
    );

    expect(stamped).toBe(id); // same local record — additive, not a new row
    const entry = await store.getById(id);
    expect(entry?.id).toBe(id);
    expect(entry?.request).toEqual({ v: 2 });
    expect(entry?.appId).toBe('swap-uuid');
    expect(entry?.appGraph).toEqual({ swapId: 'swap-uuid', curveSetId: 'cs' });
  });

  it('preserves a prior appId/appGraph across a re-save that omits them', async () => {
    const store = makeStore();
    const id = await store.save({ v: 1 }, { appId: 'a', appGraph: { swapId: 'a' } });
    await store.save({ v: 2 }, { id, name: 'renamed' });

    const entry = await store.getById(id);
    expect(entry?.appId).toBe('a');
    expect(entry?.appGraph).toEqual({ swapId: 'a' });
    expect(entry?.name).toBe('renamed');
  });

  it('round-trips appId/appGraph through the persisted rows (fromApi/toApi)', async () => {
    // Two store instances share ONE backend (the fake client) — the second
    // instance re-reads the rows the first wrote, proving the row payload
    // round-trips the bridge fields.
    const shared = makeFakeCrudClient();
    const storeA = createWrappedStore<Req>({ storageKey: KEY, client: shared, deriveName: (r) => `req-${r.v}` });
    const id = await storeA.save({ v: 1 }, { appId: 'a', appGraph: { swapId: 'a', curveIds: { d: 'c1' } } });

    const storeB = createWrappedStore<Req>({ storageKey: KEY, client: shared, deriveName: (r) => `req-${r.v}` });
    const reloaded = await storeB.getById(id);
    expect(reloaded?.appId).toBe('a');
    expect(reloaded?.appGraph).toEqual({ swapId: 'a', curveIds: { d: 'c1' } });
  });

  it('leaves appId undefined for an unsaved (local-only) entry', async () => {
    const store = makeStore();
    const id = await store.save({ v: 1 });
    const entry = await store.getById(id);
    expect(entry?.appId).toBeUndefined();
    expect(entry?.appGraph).toBeUndefined();
  });
});

describe('wrappedStore — one trade at a time (no all-rows load)', () => {
  function seeded(n: number) {
    const client = makeFakeCrudClient({ searching: true });
    const store = createWrappedStore<Req>({ storageKey: KEY, client, deriveName: r => `req-${r.v}` });
    return { client, store, ids: (async () => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) ids.push(await store.save({ v: i }, { name: `Trade ${i}` }));
      return ids;
    })() };
  }

  it('finds a trade by its local id with one search call, never scanning the table', async () => {
    const { client, store, ids } = seeded(450);
    const all = await ids;
    store.invalidate();
    client.listCalls.length = 0;
    const entry = await store.getById(all[321]);
    expect(entry?.request).toEqual({ v: 321 });
    expect(entry?.name).toBe('Trade 321');
    expect(client.listCalls).toEqual([expect.objectContaining({ q: all[321], limit: 50, offset: 0 })]);
    // A trade that does not exist: one search, no scan.
    client.listCalls.length = 0;
    expect(await store.getById('no-such-trade')).toBeNull();
    expect(client.listCalls).toHaveLength(1);
  });

  it('opens a trade by its row id, and by the row id of its priced row', async () => {
    const { client, store, ids } = seeded(3);
    const [first] = await ids;
    const recordUuid = (await store.getById(first))!.recordUuid!;
    store.invalidate();
    expect((await store.getById(recordUuid))?.id).toBe(first);
    const priced = await client.create({ name: `${first} · priced`, request: { pricing: {} } });
    store.invalidate();
    expect((await store.getById((priced as { data: { id: string } }).data.id))?.id).toBe(first);
  });

  it('reads every trade page by page only when asked (bulk), with progress', async () => {
    const { client, store, ids } = seeded(450);
    await ids;
    client.listCalls.length = 0;
    const progress: Array<{ done: number; total: number | null }> = [];
    const all = await store.getAll({ onProgress: p => progress.push(p) });
    expect(all).toHaveLength(450);
    expect(client.listCalls.map(c => c?.offset)).toEqual([0, 200, 400]);
    expect(progress[progress.length - 1]).toEqual({ done: 450, total: 450 });
  });

  it('a save of a known trade patches its row (no new row)', async () => {
    const { client, store, ids } = seeded(2);
    const [first] = await ids;
    store.invalidate();
    await store.save({ v: 99 }, { id: first, name: 'Renamed' });
    expect(client.rows.size).toBe(2);
    store.invalidate();
    expect(await store.getById(first)).toMatchObject({ name: 'Renamed', request: { v: 99 } });
  });
});
