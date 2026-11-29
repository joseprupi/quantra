import { describe, expect, it, vi } from 'vitest';

// Reading inflation swaps (Home / Settings counts, the list page) must not
// write anything. The old store hook re-saved every inflation index embedded
// in a stored swap on each read: a new index version per page load, and a
// user's edited index overwritten by an old embedded copy.
const { indexSave, indexCreate, indexPatch, swapsClient } = vi.hoisted(() => {
  const swapsClient = {
    create: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    get: vi.fn(),
    list: vi.fn(),
  };
  return { indexSave: vi.fn(), indexCreate: vi.fn(), indexPatch: vi.fn(), swapsClient };
});

vi.mock('../api/crud', () => ({
  swapsInflation: swapsClient,
  indices: { create: indexCreate, patch: indexPatch, list: vi.fn(), get: vi.fn(), delete: vi.fn() },
}));
vi.mock('./indices', () => ({
  indexStore: { save: indexSave },
  // The removed backfill went through this helper; any write path counts.
  saveInflationIndexSpecs: async (specs: unknown[]) => { for (const s of specs) await indexSave(s); },
}));

import { getInflationSwaps } from './inflationSwaps';

describe('inflation swap store reads are side-effect free', () => {
  it('getInflationSwaps performs no write of any kind', async () => {
    swapsClient.list.mockResolvedValue({
      ok: true,
      duration_ms: 0,
      data: {
        items: [{
          id: '00000000-0000-4000-8000-000000000001',
          name: 'zc',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          deleted_at: null,
          request: {
            __wrapper__: true,
            local_id: 'zc',
            request: {
              pricing: { inflation: { inflation_indices: [{ id: 'EUHICP', currency: 'EUR' }] } },
              swaps: [{ zero_coupon_inflation_swap: { swap_type: 'Payer' } }],
            },
          },
        }],
        page: { limit: 200, offset: 0, has_more: false },
      },
    });

    const entries = await getInflationSwaps();
    await getInflationSwaps();

    expect(entries).toHaveLength(1);
    expect(indexSave).not.toHaveBeenCalled();
    expect(indexCreate).not.toHaveBeenCalled();
    expect(indexPatch).not.toHaveBeenCalled();
    expect(swapsClient.create).not.toHaveBeenCalled();
    expect(swapsClient.patch).not.toHaveBeenCalled();
  });
});
