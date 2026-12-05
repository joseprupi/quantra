// The swaption pipeline with the orchestrator mocked: paste a cube → use it
// as the surface → the surface step reads it (probe + spread sample) →
// validate (residuals at the quoted nodes) → save (the cube as an option
// sheet, the surface with its provenance) → open it again from the list
// link (?vol_surface=&step=validate): the cube loads from the provenance and
// Validate runs again. Synthetic numbers only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';

type Surface = Record<string, any>;

const { postMock, getMock, store, sheets } = vi.hoisted(() => ({
  postMock: vi.fn(),
  getMock: vi.fn(),
  store: { surfaces: [] as Surface[] },
  sheets: new Map<string, { summary: Record<string, unknown>; cube: unknown }>(),
}));

vi.mock('react-plotly.js', () => ({ default: () => null }));
vi.mock('../../../../../hooks/useAsOfDate', () => ({ useAsOfDate: () => ({ asOfDate: '2026-11-19', setAsOfDate: vi.fn() }) }));
vi.mock('../../../../../lib/api/orchestrator', () => ({ orchestratorPost: postMock, orchestratorGet: getMock }));
vi.mock('../../../../../lib/storage/volSurfaces', () => ({
  getVolSurfaces: () => store.surfaces.map((s) => JSON.parse(JSON.stringify(s))),
  refreshVolSurfaces: vi.fn(() => Promise.resolve(store.surfaces.map((s) => JSON.parse(JSON.stringify(s))))),
  saveVolSurface: vi.fn((s: Surface) => {
    store.surfaces = [...store.surfaces.filter((x) => x.id !== s.id), JSON.parse(JSON.stringify(s))];
    return Promise.resolve(s);
  }),
  volSurfaceUuid: (id: string) => (store.surfaces.some((s) => s.id === id) ? `uuid-${id}` : undefined),
}));

const swapPoint = (n: number, rate: number) => ({
  type: 'SwapHelper',
  point: { rate, tenor: { n, unit: 'Years' }, calendar: 'TARGET', sw_fixed_leg_frequency: 'Annual', sw_fixed_leg_convention: 'ModifiedFollowing', sw_fixed_leg_day_counter: 'Thirty360', sw_floating_leg_index: 'EURIBOR_6M', float_index: { id: 'EURIBOR_6M' }, spread: 0, fwd_start: { n: 0, unit: 'Days' } },
});
vi.mock('../../../../../lib/storage/curveSets', () => ({
  getSavedCurveSets: () => [{ id: 'cs_usd', name: 'USD set', currency: 'USD', refs: [] }, { id: 'cs_eur', name: 'EUR set', currency: 'EUR', refs: [] }],
  // Only the EUR set forwards EURIBOR_6M (the USD set is listed first).
  resolveCurveSetCurves: (cs: { id: string }) => cs.id !== 'cs_eur' ? [
    { id: 'usd_disc', role: 'discount', day_counter: 'Actual365Fixed', interpolator: 'LogLinear', bootstrap_trait: 'Discount', reference_date: '2026-11-19', points: [] },
  ] : [
    { id: 'eur_disc', role: 'discount', day_counter: 'Actual365Fixed', interpolator: 'LogLinear', bootstrap_trait: 'Discount', reference_date: '2026-11-19', points: [swapPoint(2, 0.025), swapPoint(30, 0.03)] },
    // Seeded sets mark the forwarding curve 'projection': the pick reads what the curve is built on, not the role word.
    { id: 'eur_fwd', role: 'projection', day_counter: 'Actual365Fixed', interpolator: 'LogLinear', bootstrap_trait: 'Discount', reference_date: '2026-11-19', points: [swapPoint(2, 0.027), swapPoint(30, 0.032)] },
  ],
}));
vi.mock('../../../../../lib/storage/indices', async () => {
  const actual = await vi.importActual<typeof import('../../../../../lib/storage/indices')>('../../../../../lib/storage/indices');
  const indices = [{ id: 'EURIBOR_6M', type: 'IBOR', family: 'Euribor', tenor_number: 6, tenor_time_unit: 'Months', fixing_days: 2, calendar: 'TARGET', business_day_convention: 'ModifiedFollowing', day_counter: 'Actual360', end_of_month: false, currency: 'EUR' }];
  return { ...actual, indexStore: { getAll: () => Promise.resolve(JSON.parse(JSON.stringify(indices))) } };
});

import SwaptionPipeline from './SwaptionPipeline';

const ok = <T,>(data: T, requestId = 'rid') => ({ ok: true as const, data, duration_ms: 1, requestId });
const CSV = 'expiry,tenor,strike_bp,vol_bp\n1Y,5Y,-50,74\n1Y,5Y,ATM,72\n1Y,5Y,+50,73\n5Y,5Y,-50,70\n5Y,5Y,0,68\n5Y,5Y,50,69';

/** A sample response: the forward probe (atm_levels) + the surface at the spreads asked (model = quote + 0.5 bp at ATM). */
function sampleResponse(body: any) {
  const results = body.queries.map((q: any) => {
    if (q.vol_id === 'forward_probe') return { vol_id: q.vol_id, expiries: ['2027-11-22', '2031-11-21'], atm_levels: [0.024, 0.027], vols: [0.01, 0.01] };
    const ks: number[] = q.strike_grid.strikes;
    const quote = (i: number, k: number) => (i === 0 ? 72 : 68) + Math.abs(k) * 1e4 * 0.04 + (k === 0 ? 0.5 : 0);
    const vols: number[] = [];
    for (let i = 0; i < 2; i++) for (const k of ks) vols.push(quote(i, k) / 1e4);
    return { vol_id: q.vol_id, n_expiries: 2, n_tenors: 1, n_strikes: ks.length, expiries: ['2027-11-22', '2031-11-21'], strikes: ks, vols, atm_levels: [0.024, 0.027] };
  });
  return ok({ results }, `rid-sample-${postMock.mock.calls.length}`);
}

const posted = (path: string) => postMock.mock.calls.filter(([p]) => p === path).map(([, b]) => b);

beforeEach(() => {
  store.surfaces = [];
  sheets.clear();
  postMock.mockReset();
  getMock.mockReset();
  postMock.mockImplementation(async (path: string, body: any) => {
    if (path === '/v1/vol-surfaces/sample') return sampleResponse(body);
    if (path === '/v1/option-sheets') {
      const id = `sheet-${sheets.size + 1}`;
      const summary = { id, name: body.name, kind: body.kind, version: 1, underlying_id: body.cube.swap_index_id, as_of_date: body.cube.as_of_date, lines: 6 };
      sheets.set(id, { summary, cube: body.cube });
      return ok(summary);
    }
    throw new Error(`unexpected POST ${path}`);
  });
  getMock.mockImplementation(async (path: string) => {
    if (path.startsWith('/v1/option-sheets?')) return ok({ items: [...sheets.values()].map((s) => s.summary), page: { has_more: false } });
    const m = /^\/v1\/option-sheets\/([^/]+)\/sheet$/.exec(path);
    if (m && sheets.has(m[1])) {
      const s = sheets.get(m[1])!;
      return ok({ kind: 'swaption_cube', as_of_date: '2026-11-19', cube: s.cube, option_sheet: s.summary });
    }
    return { ok: false, envelope: { code: 'not_found', error: path }, httpStatus: 404, duration_ms: 1 };
  });
});
afterEach(cleanup);

describe('SwaptionPipeline (orchestrator mocked)', () => {
  it('paste → cube as surface → surface → validate → save with provenance → validate again from the list link', async () => {
    const first = render(<MemoryRouter><SwaptionPipeline /></MemoryRouter>);
    expect(screen.getByTestId('sw-steps-fit')).toHaveAttribute('data-status', 'waiting');

    // 1 Input
    fireEvent.change(screen.getByTestId('sw-paste-text'), { target: { value: CSV } });
    fireEvent.click(screen.getByTestId('sw-read-paste'));
    expect(await screen.findByTestId('sw-cube-summary')).toHaveTextContent('EUR_SWAP_6M');
    expect(screen.getByTestId('sw-cube-table')).toHaveAttribute('data-rows', '2');
    expect(screen.getByTestId('sw-steps-input')).toHaveAttribute('data-status', 'done');

    // 2 Fit: the curve set that forwards the cube's float index is picked; the cube as the surface (no engine call), then 3 Surface reads it.
    await waitFor(() => expect(screen.getByTestId('sw-curve-set')).toHaveValue('cs_eur'));
    await waitFor(() => expect(screen.getByTestId('sw-float-index')).toHaveValue('EURIBOR_6M'));
    fireEvent.click(screen.getByTestId('sw-run-fit'));
    expect(await screen.findByTestId('sw-fit-summary')).toHaveTextContent('SmileCube3D');
    await waitFor(() => expect(screen.getByTestId('sw-slices')).toBeInTheDocument());
    const surfaceReq = posted('/v1/vol-surfaces/sample')[0] as any;
    expect(surfaceReq.queries[0].vol_id).toBe('forward_probe');
    expect(surfaceReq.queries[1].strike_grid.axis).toBe('SpreadFromATM');
    expect(surfaceReq.queries[1].strike_grid.strikes.length).toBeGreaterThan(3);
    expect(surfaceReq.pricing.as_of_date).toBe('2026-11-19');
    expect(surfaceReq.queries[1].discounting_curve_id).toBe('eur_disc');
    expect(screen.getByTestId('sw-forward-curve')).toHaveValue('eur_fwd');
    expect(screen.getByTestId('sw-surface-3d')).toHaveAttribute('data-regions', 'yes');
    fireEvent.click(screen.getByTestId('sw-surface-mode-heatmap'));
    expect(screen.getByTestId('sw-surface-heatmap')).toHaveAttribute('data-rows', '2');

    // 4 Validate: model − quote at the six quoted nodes; ATM residual 0.5 bp, +50 bp residual 1 bp.
    fireEvent.click(screen.getByTestId('sw-run-validate'));
    const summary = await screen.findByTestId('sw-residuals');
    expect(within(summary).getByTestId('sw-residuals-n')).toHaveTextContent('6');
    expect(Number(summary.getAttribute('data-rmse')) * 1e4).toBeCloseTo(Math.sqrt((0.25 * 2 + 1 * 2) / 6), 6);
    const validateReq = posted('/v1/vol-surfaces/sample').slice(-1)[0] as any;
    expect(validateReq.queries[1].strike_grid.strikes).toEqual([-0.005, 0, 0.005]);

    // 5 Save: the pasted cube becomes an option sheet, the surface records it.
    fireEvent.click(screen.getByTestId('sw-save-surface'));
    await screen.findByTestId('sw-open-in-list');
    const cubeSave = posted('/v1/option-sheets')[0] as any;
    expect(cubeSave).toMatchObject({ kind: 'swaption_cube', currency: 'EUR', name: 'EUR_SWAP_6M smile cube 2026-11-19 quotes' });
    const saved = store.surfaces[0];
    expect(saved.base.shape).toBe('SmileCube3D');
    expect(saved.provenance).toMatchObject({
      method: 'SmileCube3D',
      input_sheet_id: 'sheet-1',
      input_sheet_name: 'EUR_SWAP_6M smile cube 2026-11-19 quotes',
      curve_set_id: 'cs_eur',
      float_index_id: 'EURIBOR_6M',
      swap_index_id: 'EUR_SWAP_6M',
      discounting_curve_id: 'eur_disc',
      forwarding_curve_id: 'eur_fwd',
      saved_from: 'vol workbench',
    });
    // Every read of the session forwarded on the curve built on EURIBOR_6M.
    const sessionQueries = posted('/v1/vol-surfaces/sample').flatMap((b: any) => b.queries);
    expect(sessionQueries.length).toBeGreaterThan(2);
    for (const q of sessionQueries) expect(q).toMatchObject({ discounting_curve_id: 'eur_disc', forwarding_curve_id: 'eur_fwd' });
    expect(screen.getByTestId('sw-hw-link')).toHaveAttribute('href', `/models/swaption/new?vol_surface=${encodeURIComponent(saved.id)}`);
    first.unmount();

    // From the Vol surfaces list: Validate loads the cube from the provenance and runs.
    postMock.mockClear();
    render(
      <MemoryRouter initialEntries={[`/vol-workbench?vol_surface=uuid-${encodeURIComponent(saved.id)}&step=validate`]}>
        <SwaptionPipeline />
      </MemoryRouter>,
    );
    expect(await screen.findByTestId('sw-link-note')).toHaveTextContent('against the cube it was fitted on');
    const again = await screen.findByTestId('sw-residuals');
    expect(within(again).getByTestId('sw-residuals-n')).toHaveTextContent('6');
    expect(screen.getByTestId('sw-cube-origin')).toHaveTextContent('saved sheet');
    expect(screen.getByTestId('sw-save-surface')).toBeDisabled();
    const linkQueries = posted('/v1/vol-surfaces/sample').flatMap((b: any) => b.queries);
    expect(linkQueries.length).toBeGreaterThan(0);
    for (const q of linkQueries) expect(q).toMatchObject({ discounting_curve_id: 'eur_disc', forwarding_curve_id: 'eur_fwd' });
  }, 20000);

  it('says why a surface that does not record its quotes cannot be validated from a link', async () => {
    store.surfaces = [{ id: 'old', payload_type: 'SwaptionVolSpec', base: { shape: 'SmileCube3D', reference_date: '2026-11-19' } }];
    render(
      <MemoryRouter initialEntries={['/vol-workbench?vol_surface=uuid-old&step=validate']}>
        <SwaptionPipeline />
      </MemoryRouter>,
    );
    expect(await screen.findByTestId('sw-link-note')).toHaveTextContent('does not record the quotes it was fitted on');
  });

  it('SABR needs lognormal vols; a cube edit makes the fit stale', async () => {
    render(<MemoryRouter><SwaptionPipeline /></MemoryRouter>);
    fireEvent.change(screen.getByTestId('sw-paste-text'), { target: { value: CSV } });
    fireEvent.click(screen.getByTestId('sw-read-paste'));
    await screen.findByTestId('sw-cube-summary');
    expect(screen.getByTestId('sw-method-sabr')).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('sw-float-index')).toHaveValue('EURIBOR_6M'));
    fireEvent.click(screen.getByTestId('sw-run-fit'));
    await screen.findByTestId('sw-fit-summary');
    const cell = screen.getByTestId('sw-cube-cell-0-0-1');
    fireEvent.change(cell, { target: { value: '75' } });
    fireEvent.blur(cell, { target: { value: '75' } });
    expect(await screen.findByTestId('sw-fit-summary')).toHaveTextContent('the cube changed since: fit again');
    expect(screen.getByTestId('sw-cube-origin')).toHaveTextContent('edited (1 node), not saved');
  });
});
