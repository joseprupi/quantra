// The equity area end to end with the orchestrator mocked: what each panel
// sends (paste → forwards → calibrate → save → validate) and what it shows
// from the engine's responses. Synthetic fixtures only.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import forwardsResult from './fixtures/synthetic_ndx_like_forwards_result.json';
import calibrateResult from './fixtures/synthetic_ndx_like_svi_calibrate_result.json';
import validateResult from './fixtures/synthetic_ndx_svi_validate_result.json';
import sheetExcerpt from './fixtures/synthetic_ndx_like_sheet_excerpt.json';

const { getMock, postMock, curvesCreateMock, volCreateMock, volListMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  curvesCreateMock: vi.fn(),
  volCreateMock: vi.fn(),
  volListMock: vi.fn(),
}));

vi.mock('react-plotly.js', () => ({ default: () => null }));
vi.mock('../../../../lib/api/orchestrator', () => ({
  orchestratorGet: getMock,
  orchestratorPost: postMock,
}));
vi.mock('../../../../lib/api/crud', () => ({
  curves: { create: curvesCreateMock },
  volSurfaces: { create: volCreateMock, list: volListMock },
}));
const DISCOUNT = {
  id: '0a0a0a0a-0000-4000-8000-00000000000d',
  name: 'USD OIS synthetic',
  currency: 'USD',
  role: 'discount',
  day_counter: 'Actual365Fixed',
  interpolator: 'Linear',
  bootstrap_trait: 'InterpolatedZero',
  reference_date: '2026-09-30',
  points: [{ point_type: 'ZeroRatePoint', point: { date: '2026-09-30', zero_rate: 0.04 } }],
  createdAt: '',
  updatedAt: '',
};
vi.mock('../../../../lib/storage/curves', () => ({
  ensureCurvesLoaded: vi.fn().mockResolvedValue([]),
  getSavedCurves: vi.fn(() => [DISCOUNT]),
  refreshCurves: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../../../lib/storage/volSurfaces', () => ({ refreshVolSurfaces: vi.fn().mockResolvedValue([]) }));
vi.mock('../../../../lib/storage/indices', () => ({
  indexStore: { getAll: vi.fn().mockResolvedValue([]) },
  storedToRateIndexDef: vi.fn(),
}));

import EquityVolWorkbench from './EquityVolWorkbench';

const parsed = {
  as_of_date: '2026-09-30',
  spot: { id: 'NDX_SYN_SPOT', kind: 'Price', value: 24000, quote_type: 'Curve' },
  sheet: sheetExcerpt,
  source: { file: 'pasted json', lines: sheetExcerpt.quotes.length, spot_from: 'request', source: 'pasted', license: '', licensed: false },
  licensed: false,
};
const inputs = {
  as_of_date: '2026-09-30',
  underlying_id: 'NDX_SYN',
  spot: 24000,
  discounting_curve: DISCOUNT.id,
  dividend_curve: 'NDX_SYN_DIV_FLAT0',
  sheet: { licensed: false },
};
const save = [
  { name: 'NDX_SYN SviPerExpiry grid 2026-09-30', kind: 'BlackVolSpec', payload: { ...calibrateResult.vol_surface_spec.payload, provenance: { method: 'SviPerExpiry', licensed: false } } },
  { name: 'NDX_SYN SviPerExpiry svi 2026-09-30', kind: 'SviVolSpec', payload: { ...calibrateResult.vol_surface_spec_svi.payload, provenance: { method: 'SviPerExpiry', licensed: false } } },
];
const ok = <T,>(data: T) => ({ ok: true as const, data, duration_ms: 1, requestId: 'rid' });

function routePost(path: string) {
  if (path === '/v1/option-quotes/sheet/parse') return ok(parsed);
  if (path === '/v1/calibrate-implied-forwards') {
    return ok({ request_id: 'req-fwd', inputs, result: forwardsResult, dividend_curve: { name: 'NDX_SYN_DIV_IMPLIED 2026-09-30', currency: 'USD', points: [] } });
  }
  if (path === '/v1/calibrate-vol-surface') return ok({ request_id: 'req-cal', inputs, result: calibrateResult, save });
  if (path === '/v1/validate-vol-surface') {
    return ok({ request_id: 'req-val', inputs: { ...inputs, surface: { id: null, name: save[1].name, kind: 'SviVolSpec' } }, result: validateResult });
  }
  throw new Error(`unexpected POST ${path}`);
}

describe('EquityVolWorkbench (orchestrator mocked)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getMock.mockResolvedValue({ ok: false, envelope: { code: 'option_quotes_unavailable', error: 'not here' }, httpStatus: 503, duration_ms: 1 });
    postMock.mockImplementation(async (path: string) => routePost(path));
    curvesCreateMock.mockResolvedValue(ok({ id: 'div-curve-id', name: 'NDX_SYN_DIV_IMPLIED 2026-09-30' }));
    volCreateMock.mockResolvedValue(ok({ id: 'saved-svi-id', name: save[1].name }));
    volListMock.mockResolvedValue(ok({ items: [], page: { has_more: false } }));
  });
  afterEach(() => cleanup());

  it('runs paste → forwards → calibrate → save → validate with the engine shapes', async () => {
    render(<MemoryRouter><EquityVolWorkbench /></MemoryRouter>);
    expect(await screen.findByTestId('eq-no-licensed')).toHaveTextContent('No licensed quotes on this deployment; paste a sheet.');

    // 1. Quotes (pasted engine JSON sheet)
    fireEvent.change(screen.getByTestId('eq-paste'), { target: { value: JSON.stringify(sheetExcerpt) } });
    fireEvent.change(screen.getByTestId('eq-paste-date'), { target: { value: '2026-09-30' } });
    fireEvent.change(screen.getByTestId('eq-paste-spot'), { target: { value: '24000' } });
    fireEvent.click(screen.getByTestId('eq-parse-sheet'));
    expect(await screen.findByTestId('eq-lines')).toHaveTextContent(String(sheetExcerpt.quotes.length));
    expect(postMock).toHaveBeenCalledWith('/v1/option-quotes/sheet/parse', expect.objectContaining({ sheet: sheetExcerpt, quote_date: '2026-09-30', spot: 24000 }));
    expect(screen.getByTestId('licence-chip')).toHaveTextContent('not licensed data');

    // 2. Forwards
    fireEvent.change(screen.getByTestId('eq-discount-curve'), { target: { value: DISCOUNT.id } });
    fireEvent.click(screen.getByTestId('eq-run-forwards'));
    expect(await screen.findByTestId('eq-forwards-summary')).toHaveTextContent('8 of 8 expiries fitted');
    const fwdBody = postMock.mock.calls.find(([p]) => p === '/v1/calibrate-implied-forwards')![1];
    expect(fwdBody).toMatchObject({ sheet: sheetExcerpt, as_of_date: '2026-09-30', spot: 24000, currency: 'USD', discounting_curve: { id: DISCOUNT.id } });
    expect(screen.getByTestId('eq-forwards-table')).toHaveTextContent('24033.5970');
    fireEvent.click(screen.getByTestId('eq-save-dividend'));
    expect(await screen.findByTestId('eq-dividend-curve-id')).toHaveTextContent('div-curve-id');
    expect(curvesCreateMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'NDX_SYN_DIV_IMPLIED 2026-09-30' }));

    // 3. Calibrate (SVI, the step-2 forwards pasted)
    fireEvent.click(screen.getByTestId('eq-run-calibrate'));
    expect(await screen.findByTestId('eq-calibrate-summary')).toHaveTextContent('method SviPerExpiry');
    const calBody = postMock.mock.calls.find(([p]) => p === '/v1/calibrate-vol-surface')![1];
    expect(calBody.method).toBe('SviPerExpiry');
    expect(calBody.forwards).toEqual(forwardsResult.expiries);
    expect(calBody.svi).toEqual({ enforce_butterfly: true, enforce_calendar: true });
    expect(screen.getByTestId('eq-calibrate-summary')).toHaveTextContent('SVI slices (SviVolSpec) local vol: fail');
    fireEvent.click(screen.getByTestId('eq-save-surface-SviVolSpec'));
    await waitFor(() => expect(volCreateMock).toHaveBeenCalledWith(save[1]));
    expect(await screen.findByTestId('eq-price-link-SviVolSpec')).toBeInTheDocument();
    expect(screen.getByTestId('eq-open-in-list-SviVolSpec')).toHaveAttribute('href', '/vol-surfaces/saved-svi-id');

    // 4. Validate the surface just saved (by id) on the implied dividend curve
    await act(async () => {});
    fireEvent.click(screen.getByTestId('eq-run-validate'));
    expect(await screen.findByTestId('eq-validate-result')).toBeInTheDocument();
    const valBody = postMock.mock.calls.find(([p]) => p === '/v1/validate-vol-surface')![1];
    expect(valBody.checks).toEqual({ fit: true, arbitrage: true, simulation: false });
    expect(valBody.dividend_curve).toEqual({ id: 'div-curve-id' });
    expect(valBody.forwards).toEqual(forwardsResult.expiries);
    expect(valBody.bands).toEqual({ moneyness: [0.8, 0.9, 0.95, 1.05, 1.1, 1.2], maturities: [0.0833, 0.25, 0.5, 1, 2] });
    expect(screen.getByTestId('eq-verdict-fit')).toHaveAttribute('data-verdict', 'pass');
    expect(screen.getByTestId('eq-verdict-arbitrage')).toHaveAttribute('data-verdict', 'pass');
    expect(screen.getByTestId('eq-verdict-simulation')).toHaveAttribute('data-verdict', 'warn');
    expect(screen.getByTestId('eq-fit-bands')).toBeInTheDocument();
    // charts above the tables, from the response (bid/ask vols, clamp edges and the scanned grid present in the fixture)
    expect(screen.getByTestId('eq-residuals-plot')).toHaveAttribute('data-points', String(validateResult.fit.quotes.length));
    expect(screen.getByTestId('eq-residuals-plot')).toHaveAttribute('data-bars', String(validateResult.fit.quotes.length));
    expect(screen.getByTestId('eq-chart-residuals-caption')).toHaveTextContent("each quote's bid/ask in vol points");
    expect(screen.getByTestId('eq-chart-heatmap')).toBeInTheDocument();
    expect(screen.getByTestId('eq-atm-plot')).toHaveAttribute('data-points', String(validateResult.fit.atm_error_per_expiry.length));
    expect(screen.getByTestId('eq-mc-plot')).toHaveAttribute('data-points', String(validateResult.simulation.quotes.length));
    expect(screen.getByTestId('eq-localvol-plot')).toHaveAttribute('data-rows', String(validateResult.arbitrage.local_vol_grid.rows.length));
    const validateSmile = within(screen.getByTestId('eq-validate-result')).getByTestId('eq-smile-chart');
    expect(validateSmile).toHaveAttribute('data-band', 'yes');
    expect(validateSmile).toHaveAttribute('data-clamps', '2');
    expect(screen.getByTestId('eq-smile-caption')).toHaveTextContent('fitted region');
    fireEvent.click(screen.getByTestId('eq-residuals-outside'));
    expect(screen.getByTestId('eq-residuals-plot')).toHaveAttribute('data-points', '0');
    expect(screen.getByTestId('eq-mc-misses')).toHaveAttribute('data-rows', String(validateResult.simulation.quotes.filter((q) => !q.within_noise).length));

    // Monte Carlo on its button: simulation spec sent
    fireEvent.change(screen.getByTestId('eq-mc-paths'), { target: { value: '4096' } });
    fireEvent.click(screen.getByTestId('eq-run-mc'));
    await waitFor(() => expect(postMock.mock.calls.filter(([p]) => p === '/v1/validate-vol-surface')).toHaveLength(2));
    const mcBody = postMock.mock.calls.filter(([p]) => p === '/v1/validate-vol-surface')[1][1];
    expect(mcBody.checks).toEqual({ fit: true, arbitrage: true, simulation: true });
    expect(mcBody.simulation).toEqual({ paths: 4096, seed: 42, sequence: 'Sobol', steps_per_year: 252 });

    // Scan local vol grid: off by default, sets checks.arbitrage_grid, warns it is large
    expect(screen.getByTestId('eq-check-arbitrage-grid')).not.toBeChecked();
    expect(screen.queryByTestId('eq-arbitrage-grid-warning')).toBeNull();
    fireEvent.click(screen.getByTestId('eq-check-arbitrage-grid'));
    expect(screen.getByTestId('eq-arbitrage-grid-warning')).toHaveTextContent('Large');
    fireEvent.click(screen.getByTestId('eq-run-validate'));
    await waitFor(() => expect(postMock.mock.calls.filter(([p]) => p === '/v1/validate-vol-surface')).toHaveLength(3));
    const gridBody = postMock.mock.calls.filter(([p]) => p === '/v1/validate-vol-surface')[2][1];
    expect(gridBody.checks).toEqual({ fit: true, arbitrage: true, simulation: false, arbitrage_grid: true });
  });

  it('shows the engine error with its path', async () => {
    postMock.mockImplementation(async (path: string) => {
      if (path === '/v1/option-quotes/sheet/parse') return ok(parsed);
      return { ok: false, envelope: { code: 'equity_vol_invalid_request', error: 'filter does not fit', details: [{ path: 'filter.max_relative_spread' }] }, httpStatus: 422, duration_ms: 1 };
    });
    render(<MemoryRouter><EquityVolWorkbench /></MemoryRouter>);
    fireEvent.change(await screen.findByTestId('eq-paste'), { target: { value: JSON.stringify(sheetExcerpt) } });
    fireEvent.change(screen.getByTestId('eq-paste-spot'), { target: { value: '24000' } });
    fireEvent.click(screen.getByTestId('eq-parse-sheet'));
    await screen.findByTestId('eq-lines');
    fireEvent.change(screen.getByTestId('eq-discount-curve'), { target: { value: DISCOUNT.id } });
    fireEvent.click(screen.getByTestId('eq-run-forwards'));
    expect(await screen.findByRole('alert')).toHaveTextContent('filter does not fit (at filter.max_relative_spread)');
  });

  it('selects the surface a link names (?vol_surface=) in Validate and says what to load first', async () => {
    const row = (id: string, name: string) => ({ id, name, kind: 'SviVolSpec', payload: { provenance: { underlying_id: 'SPX', as_of_date: '2026-10-22' } }, created_at: '' });
    volListMock.mockResolvedValue(ok({ items: [row('first-id', 'First fit'), row('linked-id', 'Linked fit')], page: { has_more: false } }));
    render(
      <MemoryRouter initialEntries={['/vol-workbench?area=equity&vol_surface=linked-id&step=validate']}>
        <EquityVolWorkbench />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('eq-validate-surface')).toHaveValue('saved:linked-id'));
    expect(screen.getByTestId('eq-validate-preselected')).toHaveTextContent('“Linked fit” is selected');
    expect(screen.getByTestId('eq-validate-preselected')).toHaveTextContent('underlying SPX, as of 2026-10-22');
  });
});
