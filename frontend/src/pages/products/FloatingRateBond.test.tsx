import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// Hoisted mocks

const {
  priceFloatingBondMock,
  capturedCurveCallback,
  indexStoreGetAllMock,
  useParamsMock,
  useNavigateMock,
} = vi.hoisted(() => {
  const capturedCurveCallback: { fn?: (id: string, curve: unknown) => void } = {};
  return {
    priceFloatingBondMock: vi.fn(),
    capturedCurveCallback,
    indexStoreGetAllMock: vi.fn(),
    useParamsMock: vi.fn(),
    useNavigateMock: vi.fn(),
  };
});

// Module mocks (hoisted before imports)

vi.mock('../../lib/api/bondPricingService', () => ({
  priceFloatingBond: priceFloatingBondMock,
}));

vi.mock('react-router-dom', async importOriginal => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useParams: useParamsMock,
  useNavigate: useNavigateMock,
}));

vi.mock('../../components/Header', () => ({ default: () => null }));

vi.mock('../../components/products/CurveSetSelector', () => ({
  default: ({ onChangeCurve }: { onChangeCurve?: (id: string, curve: unknown) => void }) => {
    capturedCurveCallback.fn = onChangeCurve;
    return null;
  },
}));

vi.mock('../../components/curves/IndexPicker', () => ({ default: () => null }));
vi.mock('../../components/ui/BackLink', () => ({ default: () => null }));

vi.mock('../../lib/storage/indices', () => ({
  indexStore: { getAll: indexStoreGetAllMock },
  storedToRateIndexDef: (saved: Record<string, unknown>) => ({
    id: saved['id'],
    name: saved['family'] || saved['id'],
    index_type: 'Ibor',
    currency: 'EUR',
    tenor: { n: (saved['tenor_number'] as number) || 6, unit: saved['tenor_time_unit'] || 'Months' },
    tenor_number: (saved['tenor_number'] as number) || 6,
    tenor_time_unit: saved['tenor_time_unit'] || 'Months',
    fixing_days: (saved['fixing_days'] as number) || 2,
    calendar: saved['calendar'] || 'TARGET',
    day_counter: saved['day_counter'] || 'Actual360',
    business_day_convention: saved['business_day_convention'] || 'ModifiedFollowing',
  }),
}));

vi.mock('../../lib/storage/bonds', () => {
  const flatStore = { getById: vi.fn().mockResolvedValue(null), save: vi.fn() };
  return {
    floatingBondStore: flatStore,
    // The editor reads trade records; tests stage flat bonds on the flat store.
    floatingBondTradeStore: {
      getById: async (id: string) => {
        const flat = await flatStore.getById(id);
        return flat ? { id: flat.id, name: flat.name, request: flat, appId: flat.appId ?? (flat.appGraph as any)?.bondId, appGraph: flat.appGraph } : null;
      },
      getAll: vi.fn().mockResolvedValue([]),
      refresh: vi.fn().mockResolvedValue([]),
      save: vi.fn(),
      client: { get: vi.fn().mockResolvedValue({ ok: false }) },
      deriveName: () => 'Mock bond',
    },
    deriveFloatingBondName: () => 'Mock bond',
    generateId: vi.fn().mockReturnValue('test-id'),
  };
});

vi.mock('../../components/products/marketRefs', () => ({
  marketSelectionOf: vi.fn().mockResolvedValue({ curveSetId: '', curves: {} }),
  savedCurve: () => null,
  curveRefOrInline: (_c: unknown, inline: () => unknown) => inline(),
  isUuid: () => false,
  pricedString: () => null,
}));

vi.mock('../../lib/storage/quoteBook', () => ({
  getQuoteBook: vi.fn().mockReturnValue([]),
  getResolutionMode: vi.fn().mockReturnValue('last'),
  resolveQuoteValue: vi.fn().mockReturnValue(null),
  saveQuoteBook: vi.fn(),
}));

vi.mock('../../hooks/useAsOfDate', () => ({
  useAsOfDate: vi.fn().mockReturnValue({ asOfDate: '2026-01-15', setAsOfDate: vi.fn() }),
}));

// Import component after mocks

import FloatingRateBondPricer from './FloatingRateBond';
import { floatingBondStore } from '../../lib/storage/bonds';

// Helpers

const mockDiscountCurve = {
  id: 'mock-curve',
  name: 'Mock Curve',
  currency: 'EUR',
  role: 'discount' as const,
  day_counter: 'Actual365Fixed' as const,
  interpolator: 'LogLinear' as const,
  bootstrap_trait: 'Discount' as const,
  reference_date: '2026-01-15',
  points: [],
  createdAt: '',
  updatedAt: '',
};

const mockIborSpec = {
  id: 'EURIBOR_6M',
  type: 'IBOR',
  family: 'Euribor',
  tenor_number: 6,
  tenor_time_unit: 'Months',
  fixing_days: 2,
  calendar: 'TARGET',
  day_counter: 'Actual360',
  business_day_convention: 'ModifiedFollowing',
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

async function renderAndSetup() {
  render(<MemoryRouter><FloatingRateBondPricer /></MemoryRouter>);
  await act(async () => {
    capturedCurveCallback.fn?.('mock-curve', mockDiscountCurve);
  });
  await act(async () => {});
}

// Test suite

describe('FloatingRateBond component — pricing through the API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', makeLocalStorageMock());

    useParamsMock.mockReturnValue({ id: 'new' });
    useNavigateMock.mockReturnValue(vi.fn());
    indexStoreGetAllMock.mockResolvedValue([mockIborSpec]);


    priceFloatingBondMock.mockResolvedValue({
      success: true,
      data: { bonds: [{ npv: 100.0 }] },
      duration_ms: 10,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  // C1: success → adapter called; "Pricing Results" panel rendered
  it('C1: Price button calls priceFloatingBond; Pricing Results rendered', async () => {
    await renderAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);

    await waitFor(() => expect(priceFloatingBondMock).toHaveBeenCalledOnce());
    expect(priceFloatingBondMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(String),
    );

    await waitFor(() => expect(screen.getByText('Pricing results')).toBeInTheDocument());
    // Fixings come only from the stored index, never from the browser quote book.
    const quoteBook = await import('../../lib/storage/quoteBook');
    expect(vi.mocked(quoteBook.getQuoteBook)).not.toHaveBeenCalled();
  });

  // C2: error response — error UI rendered; no Pricing Results panel
  it('C2: bond_floating_not_found error — error UI rendered; no Pricing Results panel', async () => {
    priceFloatingBondMock.mockResolvedValue({
      success: false,
      error: 'not found',
      errorInfo: {
        category: 'not_found',
        message: 'not found',
        httpStatus: 404,
        raw: { error: 'not found', code: 'bond_floating_not_found' },
      },
      duration_ms: 5,
    });

    await renderAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);

    // Branch on code, not prose — PricingErrorCard renders title from category
    await waitFor(() => expect(screen.getByText('Not Found')).toBeInTheDocument());
    expect(screen.queryByText('Pricing results')).not.toBeInTheDocument();
  });


  // The coupon frequency follows the index tenor unless overridden.
  const frequencySelect = () =>
    screen.getByTestId('frn-frequency-mode').previousElementSibling as HTMLSelectElement;

  it('C5: a 3M index sends Quarterly coupons ("follows index")', async () => {
    indexStoreGetAllMock.mockResolvedValue([{ ...mockIborSpec, tenor_number: 3 }]);
    await renderAndSetup();
    await waitFor(() => expect(frequencySelect().value).toBe('Quarterly'));
    expect(screen.getByTestId('frn-frequency-mode')).toHaveTextContent('Follows index');
    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    fireEvent.click(priceButton);
    await waitFor(() => expect(priceFloatingBondMock).toHaveBeenCalledOnce());
    expect((priceFloatingBondMock.mock.calls[0][0] as Record<string, any>).bond.frequency).toBe('Quarterly');
  });

  it('C6: a user override sticks and is labelled; "Follow index" restores the tenor frequency', async () => {
    indexStoreGetAllMock.mockResolvedValue([{ ...mockIborSpec, tenor_number: 3 }]);
    await renderAndSetup();
    await waitFor(() => expect(frequencySelect().value).toBe('Quarterly'));
    fireEvent.change(frequencySelect(), { target: { value: 'Annual' } });
    await waitFor(() => expect(screen.getByTestId('frn-frequency-mode')).toHaveTextContent('Overridden'));
    expect(frequencySelect().value).toBe('Annual');
    fireEvent.click(screen.getByRole('button', { name: 'Follow index' }));
    await waitFor(() => expect(frequencySelect().value).toBe('Quarterly'));
  });

  it('C7: a non-standard tenor has no default: Price stays disabled until the user picks', async () => {
    indexStoreGetAllMock.mockResolvedValue([{ ...mockIborSpec, tenor_number: 5 }]);
    await renderAndSetup();
    await waitFor(() => expect(frequencySelect().value).toBe(''));
    expect(screen.getByTestId('frn-frequency-mode')).toHaveTextContent('non-standard tenor');
    const priceButton = await screen.findByRole('button', { name: 'Price' });
    expect(priceButton).toBeDisabled();
    fireEvent.change(frequencySelect(), { target: { value: 'Quarterly' } });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
  });

  it('C8: a saved bond keeps its stored frequency (older saves load as overridden)', async () => {
    indexStoreGetAllMock.mockResolvedValue([{ ...mockIborSpec, tenor_number: 3 }]);
    useParamsMock.mockReturnValue({ id: 'saved-frn' });
    vi.mocked(floatingBondStore.getById).mockResolvedValueOnce({
      id: 'saved-frn', name: 'Saved FRN', settlementDays: 2, faceAmount: 100, spread: 0.001,
      accrualDayCounter: 'Actual360', paymentConvention: 'ModifiedFollowing', fixingDays: 2,
      inArrears: false, redemption: 100, issueDate: '2026-02-02', effectiveDate: '2026-02-02',
      terminationDate: '2031-02-02', frequency: 'Semiannual', calendar: 'TARGET',
      convention: 'ModifiedFollowing', dateGenerationRule: 'Forward', indexRefId: 'EURIBOR_6M',
      discountCurveId: 'mock-curve', forecastCurveId: '', useSameCurve: true,
      createdAt: '', updatedAt: '',
    } as never);
    await renderAndSetup();
    await waitFor(() => expect(screen.getByTestId('frn-frequency-mode')).toHaveTextContent('Overridden'));
    await act(async () => {});
    expect(frequencySelect().value).toBe('Semiannual');
  });
});
