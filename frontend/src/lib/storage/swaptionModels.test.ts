import { beforeEach, describe, expect, it, vi } from 'vitest';

const crudMock = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
  get: vi.fn(),
  restore: vi.fn(),
}));
vi.mock('../api/crud', () => ({ swaptionModels: crudMock }));

import { getSwaptionModels, refreshSwaptionModels } from './swaptionModels';

const row = (name: string, kind: string, payload: Record<string, unknown>) => ({
  id: `uuid-${name}`,
  name,
  kind,
  payload,
  created_at: '2026-11-12T00:00:00Z',
  updated_at: '2026-11-12T00:00:00Z',
});

describe('swaption model store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists only calibrated Hull-White models, not the model rows saved swaptions reference', async () => {
    crudMock.list.mockResolvedValue({
      ok: true,
      data: {
        items: [
          row('hw-1', 'HullWhiteLattice', { hw_a: 0.03, hw_sigma: 0.01, rmse: 1e-4 }),
          // what the swaption save flow writes for its inline model
          row('swaptmodel', 'Bachelier', {}),
          // the demo seed's example model (marker only)
          row('Example · Bachelier (normal vol)', 'Bachelier', { seed_example: { set: 'demo' } }),
          // an HW row without parameters is not a calibration either
          row('hw-empty', 'HullWhiteLattice', {}),
        ],
        page: { has_more: false },
      },
    });
    await refreshSwaptionModels();
    const models = getSwaptionModels();
    expect(models.map((m) => m.id)).toEqual(['hw-1']);
    expect(models[0].hw_a.toFixed(2)).toBe('0.03');
  });
});
