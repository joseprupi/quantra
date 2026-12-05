// Opening a saved swaption surface in the workbench samples it on the market
// it was fitted on (the curve set, float index and curves in its provenance),
// not on the set the page would start on: here a newer set that also
// forwards EURIBOR_6M is listed first. Synthetic curves only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

type Surface = Record<string, any>;

const { postMock, store, sent } = vi.hoisted(() => ({
  postMock: vi.fn(),
  store: { surfaces: [] as Surface[] },
  sent: [] as Array<{ path: string; body: any }>,
}));

vi.mock('../../components/Header', () => ({ default: () => null }));
vi.mock('react-plotly.js', () => ({ default: () => null }));
vi.mock('../../hooks/useAsOfDate', () => ({ useAsOfDate: () => ({ asOfDate: '2025-01-15', setAsOfDate: vi.fn() }) }));
vi.mock('../../lib/storage/volSurfaces', () => ({
  getVolSurfaces: () => store.surfaces.map((s) => JSON.parse(JSON.stringify(s))),
  saveVolSurface: vi.fn(() => Promise.resolve()),
  deleteVolSurface: vi.fn(() => Promise.resolve()),
  exportVolSurfaces: vi.fn(() => '[]'),
  importVolSurfaces: vi.fn(() => []),
  volSurfaceUuid: () => undefined,
  restoreVolSurface: vi.fn(() => Promise.resolve()),
  refreshVolSurfaces: vi.fn(() => Promise.resolve([])),
}));

const swapPoint = (n: number, rate: number) => ({
  type: 'SwapHelper',
  point: { rate, tenor: { n, unit: 'Years' }, calendar: 'TARGET', sw_fixed_leg_frequency: 'Annual', sw_fixed_leg_convention: 'ModifiedFollowing', sw_fixed_leg_day_counter: 'Thirty360', sw_floating_leg_index: 'EURIBOR_6M', float_index: { id: 'EURIBOR_6M' }, spread: 0, fwd_start: { n: 0, unit: 'Days' } },
});
const curve = (id: string, role: string, r: number) => ({ id, name: id, role, day_counter: 'Actual365Fixed', interpolator: 'LogLinear', bootstrap_trait: 'Discount', reference_date: '2025-01-15', points: [swapPoint(2, r), swapPoint(30, r + 0.005)] });
const CURVES: Record<string, unknown[]> = {
  cs_other: [curve('other_disc', 'discount', 0.02), curve('other_fwd', 'projection', 0.021)],
  cs_eur: [curve('eur_disc', 'discount', 0.025), curve('eur_fwd', 'projection', 0.027)],
};
vi.mock('../../lib/storage/curveSets', () => ({
  // Newest first: the other set is listed before the one the surface was fitted on.
  getSavedCurveSets: () => [
    { id: 'cs_other', name: 'Other EUR set', currency: 'EUR', curve_refs: [{ id: 'o1', curve_id: 'other_disc', role: 'discount' }, { id: 'o2', curve_id: 'other_fwd', role: 'forward' }] },
    { id: 'cs_eur', name: 'EUR set', currency: 'EUR', curve_refs: [{ id: 'e1', curve_id: 'eur_disc', role: 'discount' }, { id: 'e2', curve_id: 'eur_fwd', role: 'forward' }] },
  ],
  resolveCurveSetCurves: (cs: { id: string }) => CURVES[cs.id] ?? [],
}));
vi.mock('../../lib/storage/indices', async () => {
  const actual = await vi.importActual<typeof import('../../lib/storage/indices')>('../../lib/storage/indices');
  const indices = [{ id: 'EURIBOR_6M', type: 'IBOR', family: 'Euribor', tenor_number: 6, tenor_time_unit: 'Months', fixing_days: 2, calendar: 'TARGET', business_day_convention: 'ModifiedFollowing', day_counter: 'Actual360', end_of_month: false, currency: 'EUR' }];
  return { ...actual, indexStore: { getAll: () => Promise.resolve(JSON.parse(JSON.stringify(indices))) } };
});
vi.mock('../../lib/api/orchestrator', () => ({
  orchestratorPost: postMock,
  listSeries: () => Promise.resolve({ ok: true, data: { series: [], count: 0 }, duration_ms: 1 }),
}));

import VolWorkbench from './VolWorkbench';

const Y = (n: number) => ({ n, unit: 'Years' });
const SABR = {
  id: 'swpt_sabr_saved',
  payload_type: 'SwaptionVolSpec',
  base: { reference_date: '2025-01-15', calendar: 'TARGET', business_day_convention: 'ModifiedFollowing', day_counter: 'Actual365Fixed', volatility_type: 'Lognormal', shape: 'SabrParams' },
  axes_expiries: [Y(1), Y(5)],
  axes_tenors: [Y(5)],
  sabr_alpha: [[0.04], [0.035]],
  sabr_beta: [[0.5], [0.5]],
  sabr_rho: [[-0.3], [-0.25]],
  sabr_nu: [[0.45], [0.4]],
  provenance: { curve_set_id: 'cs_eur', float_index_id: 'EURIBOR_6M', swap_index_id: 'EUR_SWAP_6M', discounting_curve_id: 'eur_disc', forwarding_curve_id: 'eur_fwd' },
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
};

beforeEach(() => {
  postMock.mockReset();
  sent.length = 0;
  postMock.mockImplementation((path: string, body: unknown) => {
    sent.push({ path, body: JSON.parse(JSON.stringify(body)) });
    return Promise.resolve({ ok: true, data: { results: [{ vols: [], strikes: [], expiries: [] }] }, duration_ms: 1, requestId: 'rid' });
  });
});
afterEach(cleanup);

describe('VolWorkbench: a saved surface is sampled on its own market', () => {
  it('uses the curve set and curves recorded in the provenance', async () => {
    store.surfaces = [SABR];
    const user = userEvent.setup();
    render(<MemoryRouter><VolWorkbench /></MemoryRouter>);
    await user.click(await screen.findByText('swpt_sabr_saved'));
    const samples = () => sent.filter((c) => c.path === '/v1/vol-surfaces/sample').map((c) => c.body);
    await waitFor(() => expect(samples().length).toBeGreaterThan(0), { timeout: 4000 });
    await new Promise((r) => setTimeout(r, 900));
    const queries = samples().flatMap((b) => b.queries);
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) expect({ d: q.discounting_curve_id, f: q.forwarding_curve_id }).toEqual({ d: 'eur_disc', f: 'eur_fwd' });
  }, 15000);
});
