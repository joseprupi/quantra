import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// Hoisted mocks

const {
  priceFixedBondMock,
  capturedCurveCallback,
  indexStoreGetAllMock,
  useParamsMock,
  useNavigateMock,
} = vi.hoisted(() => {
  const capturedCurveCallback: { fn?: (id: string, curve: unknown) => void } = {};
  return {
    priceFixedBondMock: vi.fn(),
    capturedCurveCallback,
    indexStoreGetAllMock: vi.fn(),
    useParamsMock: vi.fn(),
    useNavigateMock: vi.fn(),
  };
});

// Module mocks (hoisted before imports)

vi.mock('../../lib/api/bondPricingService', () => ({
  priceFixedBond: priceFixedBondMock,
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

vi.mock('../../components/ui/BackLink', () => ({ default: () => null }));

vi.mock('../../lib/storage/indices', () => ({
  indexStore: { getAll: indexStoreGetAllMock },
  storedToRateIndexDef: vi.fn(),
}));

vi.mock('../../lib/storage/bonds', () => {
  const flatStore = { getById: vi.fn().mockResolvedValue(null), save: vi.fn() };
  return {
    fixedBondStore: flatStore,
    // The editor reads trade records; tests stage flat bonds on the flat store.
    fixedBondTradeStore: {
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
    deriveFixedBondName: () => 'Mock bond',
    generateId: vi.fn().mockReturnValue('test-id'),
  };
});

vi.mock('../../components/products/marketRefs', () => ({
  marketSelectionOf: vi.fn().mockResolvedValue({ curveSetId: '', curves: {} }),
  savedCurve: (id: string | null | undefined) =>
    id === 'mock-curve'
      ? { id: 'mock-curve', name: 'Mock Curve', currency: 'EUR', role: 'discount', day_counter: 'Actual365Fixed',
          interpolator: 'LogLinear', bootstrap_trait: 'Discount', reference_date: '2026-01-15', points: [], createdAt: '', updatedAt: '' }
      : null,
  curveRefOrInline: (_c: unknown, inline: () => unknown) => inline(),
  isUuid: () => false,
  pricedString: () => null,
}));

// The product pages edit the global As-Of: a small stateful stand-in.
vi.mock('../../hooks/useAsOfDate', async () => {
  const { useState } = await import('react');
  return {
    useAsOfDate: () => {
      const [asOfDate, setAsOfDate] = useState('2026-01-15');
      return { asOfDate, setAsOfDate };
    },
  };
});

// Import component after mocks

import FixedRateBondPricer from './FixedRateBond';
import { fixedBondStore } from '../../lib/storage/bonds';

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
  render(<MemoryRouter><FixedRateBondPricer /></MemoryRouter>);
  await act(async () => {
    capturedCurveCallback.fn?.('mock-curve', mockDiscountCurve);
  });
  await act(async () => {});
}

// Test suite

describe('FixedRateBond component — pricing through the API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', makeLocalStorageMock());

    useParamsMock.mockReturnValue({ id: 'new' });
    useNavigateMock.mockReturnValue(vi.fn());
    indexStoreGetAllMock.mockResolvedValue([]);


    priceFixedBondMock.mockResolvedValue({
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
  it('C1: Price button calls priceFixedBond; Pricing Results rendered', async () => {
    await renderAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);

    await waitFor(() => expect(priceFixedBondMock).toHaveBeenCalledOnce());
    expect(priceFixedBondMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(String),
    );
    // The bond prices exactly what the form shows.
    const bond = (priceFixedBondMock.mock.calls[0][0] as Record<string, any>).bond;
    expect(bond).toMatchObject({
      frequency: 'Semiannual',
      calendar: 'TARGET',
      convention: 'ModifiedFollowing',
      termination_date_convention: 'ModifiedFollowing',
      date_generation_rule: 'Forward',
      end_of_month: false,
      accrual_day_counter: 'ActualActualBond',
      payment_convention: 'ModifiedFollowing',
      yield: { day_counter: 'Actual360', compounding: 'Compounded', frequency: 'Annual' },
    });

    await waitFor(() => expect(screen.getByText('Pricing results')).toBeInTheDocument());
  });

  // C2: error response — error UI rendered; no Pricing Results panel
  it('C2: bond_fixed_not_found error — error UI rendered; no Pricing Results panel', async () => {
    priceFixedBondMock.mockResolvedValue({
      success: false,
      error: 'not found',
      errorInfo: {
        category: 'not_found',
        message: 'not found',
        httpStatus: 404,
        raw: { error: 'not found', code: 'bond_fixed_not_found' },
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


  // Saved-trade link: a loaded bond prices by reference until the form is
  // edited; after an edit, Price must value the form (inline), not the
  // stored version. A save makes it clean again.
  it('C4: loaded bond prices by reference; after an edit it prices the form inline', async () => {
    useParamsMock.mockReturnValue({ id: 'saved-1' });
    vi.mocked(fixedBondStore.getById).mockResolvedValueOnce({
      id: 'saved-1',
      name: 'Saved bond',
      settlementDays: 2,
      faceAmount: 100,
      couponRate: 0.05,
      accrualDayCounter: 'ActualActualBond',
      paymentConvention: 'ModifiedFollowing',
      redemption: 100,
      issueDate: '2025-01-15',
      effectiveDate: '2025-01-15',
      terminationDate: '2030-01-15',
      frequency: 'Semiannual',
      calendar: 'TARGET',
      convention: 'ModifiedFollowing',
      dateGenerationRule: 'Backward',
      discountCurveId: 'mock-curve',
      yieldDayCounter: 'Actual365Fixed',
      yieldCompounding: 'Compounded',
      yieldFrequency: 'Annual',
      appId: 'srv-bond-1',
      appGraph: { bondId: 'srv-bond-1', curveSetId: 'srv-set-1', curveIds: {} },
      createdAt: '',
      updatedAt: '',
    } as never);

    await renderAndSetup();
    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    // The coupon shows the stored value exactly (it used to round to 2 dp).
    await waitFor(() => expect(screen.getByLabelText('Coupon rate (%)')).toHaveValue('5'));

    fireEvent.click(priceButton);
    await waitFor(() => expect(priceFixedBondMock).toHaveBeenCalledTimes(1));
    expect(priceFixedBondMock.mock.calls[0][0]).toEqual({ bond_id: 'srv-bond-1', as_of: '2026-01-15' });
    expect(screen.queryByTestId('unsaved-edits-note')).not.toBeInTheDocument();

    // Changing the As-Of is not a trade edit: still by reference.
    fireEvent.change(screen.getByDisplayValue('2026-01-15'), { target: { value: '2026-01-16' } });
    expect(screen.queryByTestId('unsaved-edits-note')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Coupon rate (%)'), { target: { value: '6' } });
    expect(screen.getByTestId('unsaved-edits-note')).toBeInTheDocument();

    fireEvent.click(priceButton);
    await waitFor(() => expect(priceFixedBondMock).toHaveBeenCalledTimes(2));
    const inlineBody = priceFixedBondMock.mock.calls[1][0] as Record<string, unknown>;
    expect(inlineBody.bond_id).toBeUndefined();
    expect(JSON.stringify(inlineBody)).toContain('0.06');
  });
  // Pre-flight date check: a curve dated after the As-Of holds the price
  // click until the user moves the As-Of or prices anyway.
  it('pre-flight: a dated-value curve on another date disables Price with the reason; "Set As-Of" moves it, "Price anyway" sends as before', async () => {
    render(<MemoryRouter><FixedRateBondPricer /></MemoryRouter>);
    await act(async () => {
      // A curve of values pinned to calendar dates prices only on its own date.
      capturedCurveCallback.fn?.('mock-curve', {
        ...mockDiscountCurve,
        name: 'EUR SABR example disc',
        reference_date: '2026-07-29',
        points: [{ point_type: 'ZeroRatePoint', point: { date: '2027-07-29', zero_rate: 0.02 } }] as never,
      });
    });
    await act(async () => {});

    const panel = await screen.findByTestId('pricing-date-check');
    expect(panel).toHaveTextContent('Curve “EUR SABR example disc” is dated 2026-07-29.');
    const priceButton = screen.getByRole('button', { name: 'Price' });
    // The price bar holds the price and says why.
    expect(priceButton).toBeDisabled();
    expect(screen.getByTestId('price-bar-reason')).toHaveTextContent('dated after the As-Of 2026-01-15');
    fireEvent.click(priceButton);
    await act(async () => {});
    expect(priceFixedBondMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Price anyway' }));
    await waitFor(() => expect(priceFixedBondMock).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(priceFixedBondMock.mock.calls[0][0])).toContain('2026-01-15');

    fireEvent.click(screen.getByRole('button', { name: 'Set As-Of to 2026-07-29' }));
    expect(screen.getByDisplayValue('2026-07-29')).toBeInTheDocument();
    expect(screen.queryByTestId('pricing-date-check')).not.toBeInTheDocument();
    fireEvent.click(priceButton);
    await waitFor(() => expect(priceFixedBondMock).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(priceFixedBondMock.mock.calls[1][0])).toContain('2026-07-29');
  });
});
