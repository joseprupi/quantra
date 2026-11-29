// IR Vol Sampler: request snapshots.
//
// Pins every body the workbench posts to the orchestrator, end to end from
// the rendered page: the sampler (`/v1/vol-surfaces/sample`) for each surface
// kind, the SABR Calibrate-now call (`/v1/calibrate-swaption-vol`) and the
// fitted-smile sample that follows it. The snapshots were recorded on the
// single-file workbench before it was split into components, so the split
// (and any later refactor) is checked to put the same requests on the wire.
//
// Only the storage / transport edges are mocked; the pricing assembly
// (volPricingContext, api normalizers, the swaption wire helper, swap index
// conventions, index conversion) runs for real.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

type Surface = Record<string, any>;

const { orchestratorPostMock, store, sent } = vi.hoisted(() => ({
  orchestratorPostMock: vi.fn(),
  store: { surfaces: [] as Surface[] },
  // Every posted (path, body), deep-copied at call time.
  sent: [] as Array<{ path: string; body: unknown }>,
}));

vi.mock('../../components/Header', () => ({ default: () => null }));
vi.mock('react-plotly.js', () => ({ default: () => null }));
vi.mock('../../hooks/useAsOfDate', () => ({
  useAsOfDate: () => ({ asOfDate: '2025-01-15', setAsOfDate: vi.fn() }),
}));

vi.mock('../../lib/storage/volSurfaces', () => ({
  getVolSurfaces: () => store.surfaces.map((s) => JSON.parse(JSON.stringify(s))),
  saveVolSurface: vi.fn((s: Surface) => {
    const copy = JSON.parse(JSON.stringify(s));
    const i = store.surfaces.findIndex((x) => x.id === copy.id);
    if (i >= 0) store.surfaces[i] = copy;
    else store.surfaces.push(copy);
    return Promise.resolve();
  }),
  deleteVolSurface: vi.fn(() => Promise.resolve()),
  exportVolSurfaces: vi.fn(() => '[]'),
  importVolSurfaces: vi.fn(() => []),
  volSurfaceUuid: () => undefined,
  restoreVolSurface: vi.fn(() => Promise.resolve()),
  refreshVolSurfaces: vi.fn(() => Promise.resolve([])),
}));

const swapPoint = (n: number, rate: number) => ({
  type: 'SwapHelper',
  point: {
    rate,
    tenor: { n, unit: 'Years' },
    calendar: 'TARGET',
    sw_fixed_leg_frequency: 'Annual',
    sw_fixed_leg_convention: 'ModifiedFollowing',
    sw_fixed_leg_day_counter: 'Thirty360',
    sw_floating_leg_index: 'EURIBOR_6M',
    float_index: { id: 'EURIBOR_6M' },
    spread: 0,
    fwd_start: { n: 0, unit: 'Days' },
  },
});

vi.mock('../../lib/storage/curveSets', () => ({
  getSavedCurveSets: () => [{ id: 'cs_eur', name: 'EUR set', refs: [] }],
  resolveCurveSetCurves: () => [
    {
      id: 'eur_disc',
      role: 'discount',
      day_counter: 'Actual365Fixed',
      interpolator: 'LogLinear',
      bootstrap_trait: 'Discount',
      reference_date: '2025-01-15',
      points: [swapPoint(2, 0.025), swapPoint(10, 0.028), swapPoint(30, 0.03)],
    },
    {
      id: 'eur_fwd_6m',
      role: 'forward',
      day_counter: 'Actual365Fixed',
      interpolator: 'LogLinear',
      bootstrap_trait: 'Discount',
      reference_date: '2025-01-15',
      points: [swapPoint(2, 0.027), swapPoint(10, 0.03), swapPoint(30, 0.032)],
    },
  ],
}));

vi.mock('../../lib/storage/indices', async () => {
  const actual = await vi.importActual<typeof import('../../lib/storage/indices')>('../../lib/storage/indices');
  const indices = [
    {
      id: 'EURIBOR_6M',
      type: 'IBOR',
      family: 'Euribor',
      tenor_number: 6,
      tenor_time_unit: 'Months',
      fixing_days: 2,
      calendar: 'TARGET',
      business_day_convention: 'ModifiedFollowing',
      day_counter: 'Actual360',
      end_of_month: false,
      currency: 'EUR',
    },
    {
      id: 'ESTR',
      type: 'Overnight',
      overnight_name: 'ESTR',
      fixing_days: 0,
      calendar: 'TARGET',
      business_day_convention: 'Following',
      day_counter: 'Actual360',
      currency: 'EUR',
    },
  ];
  return {
    ...actual,
    indexStore: { getAll: () => Promise.resolve(JSON.parse(JSON.stringify(indices))) },
  };
});

vi.mock('../../lib/api/orchestrator', () => ({
  orchestratorPost: orchestratorPostMock,
  listSeries: () => Promise.resolve({ ok: true, data: { series: [], count: 0 }, duration_ms: 1 }),
}));

import VolWorkbench from './VolWorkbench';

const BASE = {
  reference_date: '2025-01-15',
  calendar: 'TARGET',
  business_day_convention: 'ModifiedFollowing',
  day_counter: 'Actual365Fixed',
};
const STAMP = { createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' };
const Y = (n: number) => ({ n, unit: 'Years' });

const SURFACES: Record<string, Surface> = {
  constant: {
    id: 'swpt_const',
    payload_type: 'SwaptionVolSpec',
    base: { ...BASE, volatility_type: 'Normal', shape: 'Constant', constant_vol: 0.0085 },
    ...STAMP,
  },
  atm: {
    id: 'swpt_atm',
    payload_type: 'SwaptionVolSpec',
    base: { ...BASE, volatility_type: 'Normal', shape: 'AtmMatrix2D' },
    axes_expiries: [Y(1), Y(5)],
    axes_tenors: [Y(2), Y(10)],
    grid: [[0.0081, 0.0079], [0.0077, { quoteId: 'EUR.SWPT.VOL.5Y10Y' }]],
    ...STAMP,
  },
  cube: {
    id: 'swpt_cube',
    payload_type: 'SwaptionVolSpec',
    base: { ...BASE, volatility_type: 'Normal', shape: 'SmileCube3D' },
    axes_expiries: [Y(1), Y(5)],
    axes_tenors: [Y(5)],
    axes_strikes: [-0.005, 0, 0.005],
    strike_kind: 'SpreadFromATM',
    smile_cube_vols: [[[0.0084, 0.008, 0.0083]], [[0.0079, 0.0076, 0.0078]]],
    ...STAMP,
  },
  sabrParams: {
    id: 'swpt_sabr',
    payload_type: 'SwaptionVolSpec',
    base: { ...BASE, volatility_type: 'Lognormal', shape: 'SabrParams' },
    axes_expiries: [Y(1), Y(5)],
    axes_tenors: [Y(5)],
    sabr_alpha: [[0.04], [0.035]],
    sabr_beta: [[0.5], [0.5]],
    sabr_rho: [[-0.3], [-0.25]],
    sabr_nu: [[0.45], [0.4]],
    ...STAMP,
  },
  sabrCalibrate: {
    id: 'swpt_sabr_cal',
    payload_type: 'SwaptionVolSpec',
    base: { ...BASE, volatility_type: 'Lognormal', shape: 'SabrCalibrate' },
    axes_expiries: [Y(1)],
    axes_tenors: [Y(5)],
    axes_strikes: [-0.005, 0, 0.005],
    sabr_market_vols: [[[0.34, 0.3, 0.29]]],
    sabr_calibration_options: { beta_fixed: true, beta_value: 0.5, vega_weighted_smile_fit: false },
    ...STAMP,
  },
  equity: {
    id: 'eq_const',
    payload_type: 'BlackVolSpec',
    base: { reference_date: '2025-01-15', calendar: 'NullCalendar', business_day_convention: 'Following', day_counter: 'Actual365Fixed', shape: 'Constant', constant_vol: 0.22 },
    strikes: [80, 100, 120],
    ...STAMP,
  },
};

const CALIBRATE_RESPONSE = {
  vol_id: 'swpt_sabr_cal',
  diagnostics: {
    vol_id: 'swpt_sabr_cal',
    kind: 'SabrCalibrate',
    n_expiries: 1,
    n_tenors: 1,
    expiries: [{ n: 1, unit: 'Years' }],
    tenors: [{ n: 5, unit: 'Years' }],
    alpha_per_node: [0.041],
    beta_per_node: [0.5],
    rho_per_node: [-0.31],
    nu_per_node: [0.47],
    forward_per_node: [0.0291],
    atm_vol_per_node: [0.3],
    time_to_expiry_per_node: [1.0],
    calibration: { per_node_rmse: [0.0004], overall_rmse: 0.0004, converged: true, strikes: [-0.005, 0, 0.005] },
    warnings: [],
  },
};

function okSample(requestId: string) {
  return { ok: true, data: { results: [{ vols: [], strikes: [], expiries: [] }] }, duration_ms: 3, requestId };
}

/** Every body posted to `path`, in order (deep-copied at call time). */
function bodiesFor(path: string): unknown[] {
  return sent.filter((c) => c.path === path).map((c) => c.body);
}

/** Posted bodies with consecutive duplicates removed (auto-run re-fires). */
function distinctBodies(path: string): unknown[] {
  const out: unknown[] = [];
  for (const b of bodiesFor(path)) {
    if (out.length === 0 || JSON.stringify(out[out.length - 1]) !== JSON.stringify(b)) out.push(b);
  }
  return out;
}

async function settle() {
  // Auto-run debounce is 350 ms; give every effect-driven re-sample time to fire.
  await new Promise((r) => setTimeout(r, 900));
}

function renderPage() {
  return render(
    <MemoryRouter>
      <VolWorkbench />
    </MemoryRouter>,
  );
}

async function openSurface(user: ReturnType<typeof userEvent.setup>, id: string) {
  await user.click(await screen.findByText(id));
  await waitFor(() => expect(bodiesFor('/v1/vol-surfaces/sample').length).toBeGreaterThan(0), { timeout: 4000 });
  await settle();
}

beforeEach(() => {
  orchestratorPostMock.mockReset();
  sent.length = 0;
  orchestratorPostMock.mockImplementation((path: string, body: unknown) => {
    sent.push({ path, body: JSON.parse(JSON.stringify(body)) });
    if (path === '/v1/calibrate-swaption-vol') {
      return Promise.resolve({ ok: true, data: CALIBRATE_RESPONSE, duration_ms: 5, requestId: 'rid-cal' });
    }
    return Promise.resolve(okSample('rid-sample'));
  });
});
afterEach(cleanup);

describe('VolWorkbench request snapshots', () => {
  for (const key of ['constant', 'atm', 'cube', 'sabrParams', 'sabrCalibrate', 'equity'] as const) {
    it(`auto-sample on open: ${key}`, async () => {
      store.surfaces = [SURFACES[key]];
      const user = userEvent.setup();
      renderPage();
      await openSurface(user, SURFACES[key].id);
      expect(distinctBodies('/v1/vol-surfaces/sample')).toMatchSnapshot();
    }, 15000);
  }

  it('explicit Sample after switching to the Fast preset (ATM matrix)', async () => {
    store.surfaces = [SURFACES.atm];
    const user = userEvent.setup();
    renderPage();
    await openSurface(user, 'swpt_atm');
    await user.click(screen.getByLabelText('Auto-run on change'));
    const presetSelect = screen.getByDisplayValue('Standard');
    await user.selectOptions(presetSelect, 'Fast');
    sent.length = 0;
    await user.click(screen.getByRole('button', { name: /Sample → Sampler/ }));
    await waitFor(() => expect(bodiesFor('/v1/vol-surfaces/sample').length).toBe(1));
    expect(bodiesFor('/v1/vol-surfaces/sample')[0]).toMatchSnapshot();
    // The explicit click flips to the Sampler view.
    expect(await screen.findByRole('button', { name: /Re-sample/ })).toBeInTheDocument();
  }, 15000);

  it('new draft surface auto-samples the draft', async () => {
    store.surfaces = [SURFACES.constant];
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: /New Surface/ }));
    await waitFor(() => expect(bodiesFor('/v1/vol-surfaces/sample').length).toBeGreaterThan(0), { timeout: 4000 });
    await settle();
    expect(distinctBodies('/v1/vol-surfaces/sample')).toMatchSnapshot();
  }, 15000);

  it('SABR Calibrate now: calibrate request then the fitted-smile sample', async () => {
    store.surfaces = [SURFACES.sabrCalibrate];
    const user = userEvent.setup();
    renderPage();
    await openSurface(user, 'swpt_sabr_cal');
    sent.length = 0;
    await user.click(screen.getByRole('button', { name: /Calibrate now/ }));
    await waitFor(() => expect(bodiesFor('/v1/calibrate-swaption-vol').length).toBe(1));
    await waitFor(() => expect(bodiesFor('/v1/vol-surfaces/sample').length).toBeGreaterThan(0), { timeout: 4000 });
    await settle();
    expect(bodiesFor('/v1/calibrate-swaption-vol')[0]).toMatchSnapshot('calibrate');
    expect(bodiesFor('/v1/vol-surfaces/sample')).toMatchSnapshot('fitted-smile and auto-run samples');
    // The calibration cache is persisted onto the stored surface.
    const stored = store.surfaces.find((s) => s.id === 'swpt_sabr_cal');
    expect(stored?.sabr_last_calibration?.alpha_per_node).toEqual([0.041]);
    expect(await screen.findByText(/Calibration diagnostics/)).toBeInTheDocument();
  }, 20000);
});
