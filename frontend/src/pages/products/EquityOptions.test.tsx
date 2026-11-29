import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// Hoisted mocks

const {
  priceEquityOptionMock,
  capturedDiscountCurveCallback,
  capturedDividendCurveCallback,
  indexStoreGetAllMock,
  useParamsMock,
  useNavigateMock,
  useSearchParamsMock,
  listSavedEquitySurfacesMock,
} = vi.hoisted(() => {
  const capturedDiscountCurveCallback: { fn?: (id: string, curve: unknown) => void } = {};
  const capturedDividendCurveCallback: { fn?: (id: string, curve: unknown) => void } = {};
  return {
    priceEquityOptionMock: vi.fn(),
    capturedDiscountCurveCallback,
    capturedDividendCurveCallback,
    indexStoreGetAllMock: vi.fn(),
    useParamsMock: vi.fn(),
    useNavigateMock: vi.fn(),
    useSearchParamsMock: vi.fn(),
    listSavedEquitySurfacesMock: vi.fn(),
  };
});

// Module mocks (hoisted before imports)

vi.mock('../../lib/api/equityOptionPricingService', () => ({
  priceEquityOption: priceEquityOptionMock,
}));

vi.mock('react-router-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useParams: useParamsMock,
  useNavigate: useNavigateMock,
  useSearchParams: useSearchParamsMock,
  Link: () => null,
}));

vi.mock('../market-data/vol-workbench/equity/equityVolApi', () => ({
  listSavedEquitySurfaces: listSavedEquitySurfacesMock,
}));

vi.mock('../../components/Header', () => ({ default: () => null }));

vi.mock('../../components/products/CurveSetSelector', () => ({
  default: ({
    onChangeCurve,
    curveRole,
  }: {
    onChangeCurve?: (id: string, curve: unknown) => void;
    curveRole?: string;
  }) => {
    if (curveRole === 'discount') capturedDiscountCurveCallback.fn = onChangeCurve;
    if (curveRole === 'forward') capturedDividendCurveCallback.fn = onChangeCurve;
    return null;
  },
}));

vi.mock('../../components/ui/BackLink', () => ({ default: () => null }));

vi.mock('../../lib/storage/indices', () => ({
  indexStore: { getAll: indexStoreGetAllMock },
  storedToRateIndexDef: vi.fn().mockReturnValue(null),
  collectIndexRefIds: vi.fn().mockReturnValue([]),
}));

vi.mock('../../lib/storage/equityOptions', () => ({
  equityOptionStore: {
    getById: vi.fn().mockResolvedValue(null),
    getAll: vi.fn().mockResolvedValue([]),
    refresh: vi.fn().mockResolvedValue([]),
    save: vi.fn(),
    client: { get: vi.fn().mockResolvedValue({ ok: false }) },
    deriveName: () => 'Mock trade',
  },
  getEquityOptionEntryById: vi.fn().mockResolvedValue(null),
  saveEquityOption: vi.fn().mockResolvedValue('test-id'),
  deriveEquityOptionName: vi.fn().mockReturnValue('Mock Option'),
  EquityOptionRequest: {},
}));

vi.mock('../../lib/storage/volSurfaces', () => ({
  getVolSurfaces: vi.fn().mockReturnValue([
    { id: 'vol-1', payload_type: 'BlackVolSpec', base: { shape: 'Constant', constant_vol: 0.2 } },
  ]),
}));

vi.mock('../../lib/api-normalizers', () => ({
  curveBodyForApi: vi.fn().mockImplementation(() => ({})),
  normalizeCurveForApi: vi.fn().mockImplementation((c: unknown) => c),
  normalizeIndexDefForApi: vi.fn().mockImplementation((d: unknown) => d),
}));

vi.mock('../../hooks/useAsOfDate', () => ({
  useAsOfDate: vi.fn().mockReturnValue({ asOfDate: '2026-05-23', setAsOfDate: vi.fn() }),
}));

// Import component after mocks

import EquityOptions from './EquityOptions';

// Helpers

const mockDiscountCurve = {
  id: 'mock-discount-curve',
  name: 'Mock Discount Curve',
  currency: 'USD',
  role: 'discount' as const,
  day_counter: 'Actual365Fixed' as const,
  interpolator: 'LogLinear' as const,
  bootstrap_trait: 'Discount' as const,
  reference_date: '2026-05-23',
  points: [],
  createdAt: '',
  updatedAt: '',
};

const mockDividendCurve = {
  id: 'mock-dividend-curve',
  name: 'Mock Dividend Curve',
  currency: 'USD',
  role: 'forward' as const,
  day_counter: 'Actual365Fixed' as const,
  interpolator: 'LogLinear' as const,
  bootstrap_trait: 'Discount' as const,
  reference_date: '2026-05-23',
  points: [],
  createdAt: '',
  updatedAt: '',
};

function makeLocalStorageMock() {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, val: string) => { store[key] = val; },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { store = {}; },
  };
}

async function renderEquityOptionsAndSetup() {
  render(<MemoryRouter><EquityOptions /></MemoryRouter>);
  // Flush vol surface auto-select useEffect
  await act(async () => {});
  // Inject discount curve via CurveSetSelector callback (curveRole='discount')
  await act(async () => {
    capturedDiscountCurveCallback.fn?.('mock-discount-curve', mockDiscountCurve);
  });
  // Inject dividend curve via CurveSetSelector callback (curveRole='forward')
  await act(async () => {
    capturedDividendCurveCallback.fn?.('mock-dividend-curve', mockDividendCurve);
  });
  await act(async () => {});
}

// Test suite

describe('EquityOptions component — pricing through the API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', makeLocalStorageMock());

    useParamsMock.mockReturnValue({ id: 'new' });
    useNavigateMock.mockReturnValue(vi.fn());
    useSearchParamsMock.mockReturnValue([new URLSearchParams(), vi.fn()]);
    listSavedEquitySurfacesMock.mockResolvedValue([]);
    indexStoreGetAllMock.mockResolvedValue([]);


    // Default success return (the { options: [...] } shape)
    priceEquityOptionMock.mockResolvedValue({
      success: true,
      data: { options: [{ npv: 12.50, delta: 0.55, implied_vol: 0.22 }] },
      duration_ms: 22,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  // C1: success → adapter called; "Results" heading rendered
  it('C1: Price button calls priceEquityOption; Results rendered', async () => {
    await renderEquityOptionsAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);

    await waitFor(() => expect(priceEquityOptionMock).toHaveBeenCalledOnce());
    expect(priceEquityOptionMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(String),
    );
    const body = priceEquityOptionMock.mock.calls[0][0] as Record<string, any>;
    expect(body.equity_option).toMatchObject({ multiplier: 1, exercise_type: 'European' });
    expect(body.equity_option.strike).toBeGreaterThan(0);
    expect(body.equity_option.expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Adapter returns the { options: [...] } shape; component renders "Results" heading
    await waitFor(() => expect(screen.getByText('Pricing results')).toBeInTheDocument());
  });

  // C4: deep link from the Vol Workbench equity area → priced on the saved
  // calibrated surface by id, with the link's as-of / spot / underlying.
  it('C4: vol_surface link prices on the calibrated surface by id', async () => {
    const surfaceId = '5d0c1f7e-0000-4000-8000-000000000001';
    useSearchParamsMock.mockReturnValue([
      new URLSearchParams({ vol_surface: surfaceId, as_of: '2026-09-30', spot: '24000', underlying: 'NDX_SYN' }),
      vi.fn(),
    ]);
    listSavedEquitySurfacesMock.mockResolvedValue([
      { id: surfaceId, name: 'NDX_SYN SviPerExpiry svi 2026-09-30', kind: 'SviVolSpec' },
    ]);
    await renderEquityOptionsAndSetup();
    expect(screen.getByTestId('calibrated-surface-note')).toBeInTheDocument();
    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    fireEvent.click(priceButton);
    await waitFor(() => expect(priceEquityOptionMock).toHaveBeenCalledOnce());
    const body = priceEquityOptionMock.mock.calls[0][0] as Record<string, any>;
    expect(body.vol_surface).toEqual({ id: surfaceId });
    expect(body.as_of).toBe('2026-09-30');
    expect(body.spot).toEqual({ value: 24000, canonical_id: 'NDX_SYN' });
  });

  // C2: equity_option_spot_resolution_failed 422 → error div visible; "Results" absent
  it('C2: equity_option_spot_resolution_failed 422 — error div visible; Results absent', async () => {
    priceEquityOptionMock.mockResolvedValue({
      success: false,
      error: 'Spot quote not resolvable.',
      duration_ms: 5,
    });

    await renderEquityOptionsAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);

    await waitFor(() => expect(screen.getByText('Spot quote not resolvable.')).toBeInTheDocument());
    expect(screen.queryByText('Pricing results')).not.toBeInTheDocument();
  });

});
