import { quotesOrigin } from './EquitySaveStep';
// Equity steps: request snapshots.
//
// Pins every body the equity area posts, end to end from the rendered
// workbench: sheet parse, implied forwards, the dividend curve save, the
// calibration, the surface save, validate (fit + arbitrage), the Monte Carlo
// run and the local-vol scan. Recorded before the one-workbench refactor (the
// stepper, the shared viewer) so the refactor is checked to put the same
// requests on the wire. Synthetic fixtures only; the orchestrator is mocked.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  optionSheets: { list: vi.fn().mockResolvedValue({ ok: true, data: { items: [], page: { has_more: false } }, duration_ms: 1 }) },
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

/** Bodies posted to `path`, in order. */
const posted = (path: string) => postMock.mock.calls.filter(([p]) => p === path).map(([, b]) => JSON.parse(JSON.stringify(b)));

describe('Equity workbench request snapshots', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getMock.mockResolvedValue({ ok: false, envelope: { code: 'option_quotes_unavailable', error: 'not here' }, httpStatus: 503, duration_ms: 1 });
    postMock.mockImplementation(async (path: string) => routePost(path));
    curvesCreateMock.mockResolvedValue(ok({ id: 'div-curve-id', name: 'NDX_SYN_DIV_IMPLIED 2026-09-30' }));
    volCreateMock.mockResolvedValue(ok({ id: 'saved-svi-id', name: save[1].name }));
    volListMock.mockResolvedValue(ok({ items: [], page: { has_more: false } }));
  });
  afterEach(() => cleanup());

  it('parse → forwards → dividend save → calibrate → save → validate → MC → grid scan', async () => {
    render(<MemoryRouter><EquityVolWorkbench /></MemoryRouter>);
    await screen.findByTestId('eq-no-licensed');
    fireEvent.change(screen.getByTestId('eq-paste'), { target: { value: JSON.stringify(sheetExcerpt) } });
    fireEvent.change(screen.getByTestId('eq-paste-date'), { target: { value: '2026-09-30' } });
    fireEvent.change(screen.getByTestId('eq-paste-spot'), { target: { value: '24000' } });
    fireEvent.click(screen.getByTestId('eq-parse-sheet'));
    await screen.findByTestId('eq-lines');

    fireEvent.change(screen.getByTestId('eq-discount-curve'), { target: { value: DISCOUNT.id } });
    fireEvent.click(screen.getByTestId('eq-run-forwards'));
    await screen.findByTestId('eq-forwards-summary');
    fireEvent.click(screen.getByTestId('eq-save-dividend'));
    await screen.findByTestId('eq-dividend-curve-id');

    fireEvent.click(screen.getByTestId('eq-run-calibrate'));
    await screen.findByTestId('eq-calibrate-summary');
    fireEvent.click(screen.getByTestId('eq-save-surface-SviVolSpec'));
    await waitFor(() => expect(volCreateMock).toHaveBeenCalled());
    await screen.findByTestId('eq-price-link-SviVolSpec');

    await act(async () => {});
    fireEvent.click(screen.getByTestId('eq-run-validate'));
    await screen.findByTestId('eq-validate-result');
    fireEvent.change(screen.getByTestId('eq-mc-paths'), { target: { value: '4096' } });
    fireEvent.click(screen.getByTestId('eq-run-mc'));
    await waitFor(() => expect(posted('/v1/validate-vol-surface')).toHaveLength(2));
    fireEvent.click(screen.getByTestId('eq-check-arbitrage-grid'));
    fireEvent.click(screen.getByTestId('eq-run-validate'));
    await waitFor(() => expect(posted('/v1/validate-vol-surface')).toHaveLength(3));

    expect(posted('/v1/option-quotes/sheet/parse')).toMatchSnapshot('parse');
    expect(posted('/v1/calibrate-implied-forwards')).toMatchSnapshot('forwards');
    expect(curvesCreateMock.mock.calls.map(([b]) => b)).toMatchSnapshot('dividend curve save');
    expect(posted('/v1/calibrate-vol-surface')).toMatchSnapshot('calibrate');
    expect(volCreateMock.mock.calls.map(([b]) => b)).toMatchSnapshot('surface save');
    expect(posted('/v1/validate-vol-surface')).toMatchSnapshot('validate, MC, grid scan');
  }, 20000);
});

describe('surface save provenance', () => {
  it('a pasted sheet saves the engine entry as is; a saved sheet adds its id, name and the request id', async () => {
    const { saveBody } = await import('./EquitySaveStep');
    const entry = save[1] as never as Parameters<typeof saveBody>[0];
    expect(saveBody(entry, entry.name, { kind: 'pasted' } as never, 'req-cal')).toEqual({ ...entry, name: entry.name });
    const body = saveBody(entry, 'renamed', { kind: 'entity', id: 'sheet-7', name: 'NDX sheet' } as never, 'req-cal');
    expect(body.name).toBe('renamed');
    expect(body.payload.provenance).toEqual({ method: 'SviPerExpiry', licensed: false, input_sheet_id: 'sheet-7', input_sheet_name: 'NDX sheet', engine_request_id: 'req-cal' });
    expect(entry.payload.provenance).toEqual({ method: 'SviPerExpiry', licensed: false });
  });
});

describe('Save card wording', () => {
  it('names a saved sheet, not "pasted quotes"', () => {
    expect(quotesOrigin(false, { kind: 'entity', name: 'Index B (NDX-like)' })).toBe('from the saved sheet “Index B (NDX-like)”');
    expect(quotesOrigin(false, { kind: 'pasted' })).toBe('from pasted quotes');
    expect(quotesOrigin(true, { kind: 'entity', name: 'x' })).toBe('from licensed quotes');
  });
});
