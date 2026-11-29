import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// Hoisted mocks

const {
  priceIrSwapMock,
  capturedCurveCallback,
  capturedIndexPick,
  indexStoreGetAllMock,
  useParamsMock,
  useNavigateMock,
  getEntryMock,
  snapshotListMock,
} = vi.hoisted(() => {
  const capturedCurveCallback: { fn?: (id: string, curve: unknown) => void } = {};
  const capturedIndexPick: { fn?: (ref: { id: string }) => void } = {};
  return {
    priceIrSwapMock: vi.fn(),
    capturedCurveCallback,
    capturedIndexPick,
    indexStoreGetAllMock: vi.fn(),
    useParamsMock: vi.fn(),
    useNavigateMock: vi.fn(),
    getEntryMock: vi.fn(),
    snapshotListMock: vi.fn(),
  };
});

vi.mock('../../lib/api/portfolio', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/api/portfolio')>();
  return { ...actual, marketSnapshots: { ...actual.marketSnapshots, list: snapshotListMock } };
});

// Module mocks (hoisted before imports)

vi.mock('../../lib/api/irSwapPricingService', () => ({
  priceIrSwap: priceIrSwapMock,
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

vi.mock('../../components/curves/IndexPicker', () => ({
  default: ({ label, onChange }: { label?: string; onChange?: (ref: { id: string }) => void }) => {
    if (label === 'Floating index') capturedIndexPick.fn = onChange;
    return null;
  },
}));
vi.mock('../../components/ui/BackLink', () => ({ default: () => null }));

vi.mock('../../lib/storage/indices', () => ({
  indexStore: {
    getAll: indexStoreGetAllMock,
    getById: async (id: string) =>
      ((await indexStoreGetAllMock()) as Array<{ id: string }>).find((d) => d.id === id) ?? null,
  },
  storedToRateIndexDef: (saved: Record<string, unknown>) => ({
    id: saved['id'],
    name: saved['family'] || saved['id'],
    index_type: saved['type'] === 'Overnight' ? 'Overnight' : 'Ibor',
    currency: 'EUR',
    tenor: { n: (saved['tenor_number'] as number) || 3, unit: saved['tenor_time_unit'] || 'Months' },
    tenor_number: (saved['tenor_number'] as number) || 3,
    tenor_time_unit: saved['tenor_time_unit'] || 'Months',
    fixing_days: (saved['fixing_days'] as number) || 2,
    calendar: saved['calendar'] || 'TARGET',
    day_counter: saved['day_counter'] || 'Actual360',
    business_day_convention: saved['business_day_convention'] || 'ModifiedFollowing',
  }),
}));

vi.mock('../../lib/storage/swaps', () => ({
  irSwapStore: {
    getById: getEntryMock,
    getAll: vi.fn().mockResolvedValue([]),
    refresh: vi.fn().mockResolvedValue([]),
    save: vi.fn(),
    client: { get: vi.fn().mockResolvedValue({ ok: false }) },
    deriveName: () => 'Mock Swap',
  },
  getIrSwapEntryById: getEntryMock,
  saveIrSwap: vi.fn().mockResolvedValue('test-id'),
  deriveIrSwapName: vi.fn().mockReturnValue('Mock Swap'),
  getIrSwaps: vi.fn().mockResolvedValue([]),
  replaceIrSwaps: vi.fn(),
  clearIrSwaps: vi.fn(),
}));

vi.mock('../../lib/marketDataBackend', () => ({
  getMdBackendSettings: vi.fn().mockReturnValue({ enabled: false, baseUrl: '' }),
}));

vi.mock('../../lib/storage/volSurfaces', () => ({
  getVolSurfaces: vi.fn().mockReturnValue([]),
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

vi.mock('../../components/products/marketRefs', () => ({
  marketSelectionOf: vi.fn().mockResolvedValue({ curveSetId: '', curves: { discount: 'mock-curve' } }),
  savedCurve: (id: string | null | undefined) => (id === 'mock-curve' ? mockCurveForRefs : null),
  curveRefOrInline: (_c: unknown, inline: () => unknown) => inline(),
  isUuid: () => false,
  pricedString: () => null,
}));

const mockCurveForRefs = {
  id: 'mock-curve', name: 'Mock Curve', currency: 'EUR', role: 'discount', day_counter: 'Actual365Fixed',
  interpolator: 'LogLinear', bootstrap_trait: 'Discount', reference_date: '2026-01-15', points: [], createdAt: '', updatedAt: '',
};

// Import component after mocks

import IrSwap from './IrSwap';
import { __resetSnapshotCacheForTests } from '../../components/products/MarketSnapshotSelect';
import { getIrSwapEntryById } from '../../lib/storage/swaps';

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
  id: 'ibor-1',
  type: 'IBOR',
  family: 'Euribor',
  tenor_number: 3,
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

async function renderIrSwapAndSetup() {
  render(<MemoryRouter><IrSwap /></MemoryRouter>);
  // Trigger the mock CurveSetSelector callback to set discountCurve state
  await act(async () => {
    capturedCurveCallback.fn?.('mock-curve', mockDiscountCurve);
  });
  // Flush indexStore.getAll() promise so indexRef.id is auto-set
  await act(async () => {});
}

// Test suite: C1–C4 component tests

describe('IrSwap component — pricing through the API adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', makeLocalStorageMock());

    // Re-apply return values after clearAllMocks
    useParamsMock.mockReturnValue({ id: 'new' });
    useNavigateMock.mockReturnValue(vi.fn());
    indexStoreGetAllMock.mockResolvedValue([mockIborSpec]);


    snapshotListMock.mockResolvedValue({ ok: true, duration_ms: 1, data: { items: [], page: { has_more: false } } });
    __resetSnapshotCacheForTests();

    // Default success return from adapter
    priceIrSwapMock.mockResolvedValue({
      success: true,
      data: { swaps: [{ npv: 1234.56 }] },
      duration_ms: 10,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  // C1: prices via orchestrator → Swap Results rendered
  it('C1: Price button calls priceIrSwap; Swap Results rendered', async () => {
    await renderIrSwapAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);

    await waitFor(() => expect(priceIrSwapMock).toHaveBeenCalledOnce());
    expect(priceIrSwapMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(String),
    );
    // Every leg convention on screen reaches the wire; spread is a decimal.
    const swap = (priceIrSwapMock.mock.calls[0][0] as Record<string, any>).swap;
    expect(swap.fixed_leg).toMatchObject({
      day_counter: 'Thirty360',
      payment_convention: 'ModifiedFollowing',
      schedule: { frequency: 'Annual', calendar: 'TARGET', date_generation_rule: 'Backward' },
    });
    expect(swap.floating_leg).toMatchObject({ spread: 0, day_counter: 'Actual360' });
    expect(swap.swap_type).toMatch(/^(Payer|Receiver)$/);

    // Adapter returns the { swaps: [...] } shape; component renders result panel
    await waitFor(() => expect(screen.getByText('Pricing results')).toBeInTheDocument());
  });

  // C2: error response — PricingErrorCard rendered; NPV panel absent
  it('C2: not_found error — PricingErrorCard rendered; no NPV panel', async () => {
    priceIrSwapMock.mockResolvedValue({
      success: false,
      error: 'not found',
      errorInfo: {
        category: 'not_found',
        message: 'not found',
        httpStatus: 404,
        raw: { error: 'not found', code: 'swap_ir_not_found' },
      },
      duration_ms: 5,
    });

    await renderIrSwapAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);

    // Error card title for not_found category
    await waitFor(() => expect(screen.getByText('Not Found')).toBeInTheDocument());
    // NPV result panel not shown (branch on code, not prose)
    expect(screen.queryByText('Pricing results')).not.toBeInTheDocument();
  });

  // C5: a SUCCESSFUL price threads the call's request id onto the
  // Swap Results card — the id is rendered (copyable) and the dev-gated
  // "View trace" link points at /investigate?request_id=<that id>. This is the
  // doorway that lets a price that "works" still be investigated.
  it('C5: success surfaces the request id + an enabled View trace link', async () => {
    priceIrSwapMock.mockResolvedValue({
      success: true,
      data: { swaps: [{ npv: 1234.56 }] },
      duration_ms: 10,
      requestId: 'rid-swap-success-1',
    });

    await renderIrSwapAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);

    await waitFor(() => expect(screen.getByText('Pricing results')).toBeInTheDocument());

    // The id is visible on the card without clicking anything.
    expect(screen.getByText('rid-swap-success-1')).toBeInTheDocument();

    // The dev-gated deep link is live and URL-encodes the id into the query.
    const link = screen.getByRole('link', { name: 'View trace' });
    expect(link).toHaveAttribute('href', '/investigate?request_id=rid-swap-success-1');
  });

  // C6: per-period cashflows render in the ORIGINAL tabbed "Flows" card for a
  // vanilla swap — fed by the new top-level fixed_leg_flows/floating_leg_flows.
  // The default Fixed tab shows fixed-leg rows; clicking Floating reveals the
  // floating-leg rows (with a fixing date). The CSV download is present, and
  // there is no separate standalone "Cashflows" section (flows shown once).
  it('C6: renders cashflows in the tabbed Flows card (fixed + floating)', async () => {
    priceIrSwapMock.mockResolvedValue({
      success: true,
      data: {
        swaps: [{
          npv: 1234.56,
          fixed_leg_flows: [{
            payment_date: '2027-02-13',
            accrual_start_date: '2026-02-11',
            accrual_end_date: '2027-02-11',
            amount: 250000,
            discount: 0.985123,
            present_value: 246250,
            rate: 0.025,
          }],
          floating_leg_flows: [{
            payment_date: '2026-08-13',
            accrual_start_date: '2026-02-11',
            accrual_end_date: '2026-08-11',
            fixing_date: '2026-02-09',
            index_fixing: 0.0231,
            amount: 115000,
            discount: 0.992001,
            present_value: 114080,
            rate: 0.0231,
          }],
        }],
      },
      duration_ms: 10,
    });

    await renderIrSwapAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    fireEvent.click(priceButton);

    // The original tabbed card heading is "Flows" (not a separate "Cashflows").
    await waitFor(() => expect(screen.getByText('Cash flows')).toBeInTheDocument());
    expect(screen.queryByText('Cashflows')).not.toBeInTheDocument();

    // CSV download button is present for vanilla.
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeInTheDocument();

    // Default Fixed tab: fixed-leg row — payment date + amount + PV.
    expect(screen.getByText('2027-02-13')).toBeInTheDocument();
    expect(screen.getByText('250,000.00')).toBeInTheDocument();
    expect(screen.getByText('246,250.00')).toBeInTheDocument();

    // Switch to the Floating tab: floating-leg row — payment date, fixing date,
    // and PV. (Fixed leg carries no fixing date.)
    fireEvent.click(screen.getByRole('tab', { name: 'Floating leg' }));
    await waitFor(() => expect(screen.getByText('2026-08-13')).toBeInTheDocument());
    expect(screen.getByText('2026-02-09')).toBeInTheDocument();
    expect(screen.getByText('114,080.00')).toBeInTheDocument();
  });

  // C7: empty flows render the empty state in the tabbed card without crashing,
  // and there is no duplicate standalone "Cashflows" section.
  it('C7: empty flows render the empty state without crashing', async () => {
    priceIrSwapMock.mockResolvedValue({
      success: true,
      data: { swaps: [{ npv: 1234.56, fixed_leg_flows: [], floating_leg_flows: [] }] },
      duration_ms: 10,
    });

    await renderIrSwapAndSetup();

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    fireEvent.click(priceButton);

    await waitFor(() => expect(screen.getByText('Cash flows')).toBeInTheDocument());

    // Empty state for the active tab; no crash, no separate Cashflows section.
    expect(screen.getByText('No cash flows returned.')).toBeInTheDocument();
    expect(screen.queryByText('Cashflows')).not.toBeInTheDocument();
    // Swap Results card still renders alongside the empty Flows card.
    expect(screen.getByText('Pricing results')).toBeInTheDocument();
  });


  // Saved-trade link: a loaded swap prices by reference until the form is
  // edited; after an edit Price values the form (inline).
  it('C8: loaded swap prices by reference; after editing the rate it prices inline', async () => {
    useParamsMock.mockReturnValue({ id: 'saved-swap' });
    vi.mocked(getIrSwapEntryById).mockResolvedValueOnce({
      id: 'saved-swap',
      name: 'Saved swap',
      request: {
        pricing: { as_of_date: '2026-01-15', curves: [] },
        swaps: [{
          vanilla_swap: {
            swap_type: 'Payer',
            fixed_leg: { notional: 1000000, rate: 0.03 },
            floating_leg: { notional: 1000000, index: { id: 'ibor-1' } },
          },
        }],
      },
      appId: 'srv-swap-1',
      appGraph: { swapId: 'srv-swap-1' },
    } as never);

    await renderIrSwapAndSetup();
    await act(async () => {});
    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());

    fireEvent.click(priceButton);
    await waitFor(() => expect(priceIrSwapMock).toHaveBeenCalledTimes(1));
    expect(priceIrSwapMock.mock.calls[0][0]).toMatchObject({ swap_id: 'srv-swap-1' });

    const rateInput = screen.getByLabelText('Fixed rate (%)');
    expect(rateInput).toHaveValue('3');
    fireEvent.change(rateInput, { target: { value: '4' } });
    expect(screen.getByTestId('unsaved-edits-note')).toBeInTheDocument();

    fireEvent.click(priceButton);
    await waitFor(() => expect(priceIrSwapMock).toHaveBeenCalledTimes(2));
    const inlineBody = priceIrSwapMock.mock.calls[1][0] as Record<string, unknown>;
    expect(inlineBody.swap_id).toBeUndefined();
    expect(JSON.stringify(inlineBody)).toContain('0.04');
  });

  it('C9: an overnight float index sends no floating-leg day counter', async () => {
    indexStoreGetAllMock.mockResolvedValue([{ ...mockIborSpec, id: 'sonia-1', type: 'Overnight', overnight_name: 'SONIA' }]);
    await renderIrSwapAndSetup();
    await act(async () => {});
    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    fireEvent.click(priceButton);
    await waitFor(() => expect(priceIrSwapMock).toHaveBeenCalledOnce());
    const swap = (priceIrSwapMock.mock.calls[0][0] as Record<string, any>).swap;
    expect(swap.floating_leg.day_counter).toBeUndefined();
    expect(swap.floating_leg.spread).toBe(0);
  });

  it('C10: an overnight index picked on a Vanilla swap sticks when IBOR indices exist too', async () => {
    // The auto-preselect reset any non-IBOR pick to the first IBOR, so once an
    // IBOR was saved (the demo examples seed EURIBOR_6M) a SONIA swap silently
    // priced on that IBOR. A stored overnight index carries no family/tenor.
    const sonia = {
      id: 'sonia-1',
      type: 'Overnight',
      overnight_name: 'SONIA',
      currency: 'GBP',
      fixing_days: 0,
      calendar: 'UnitedKingdom',
      day_counter: 'Actual365Fixed',
    };
    indexStoreGetAllMock.mockResolvedValue([mockIborSpec, sonia]);
    await renderIrSwapAndSetup();
    await act(async () => {
      capturedIndexPick.fn?.({ id: 'sonia-1' });
    });
    await act(async () => {});
    await act(async () => {});
    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    fireEvent.click(priceButton);
    await waitFor(() => expect(priceIrSwapMock).toHaveBeenCalledOnce());
    const body = priceIrSwapMock.mock.calls[0][0] as Record<string, any>;
    const indexIds = (body.swap?.pricing?.indices ?? []).map((d: { id?: string }) => d.id);
    expect(indexIds).toEqual(['sonia-1']);
  });
});

// Market snapshot in the pricing context (portfolio P1)

describe('IrSwap — market snapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', makeLocalStorageMock());
    __resetSnapshotCacheForTests();
    useParamsMock.mockReturnValue({ id: 'new' });
    useNavigateMock.mockReturnValue(vi.fn());
    indexStoreGetAllMock.mockResolvedValue([mockIborSpec]);
    priceIrSwapMock.mockResolvedValue({ success: true, data: { swaps: [{ npv: 1234.56 }] }, duration_ms: 10, requestId: 'req-snap' });
    snapshotListMock.mockResolvedValue({
      ok: true,
      duration_ms: 1,
      data: {
        items: [
          { id: 'snap-1', name: 'EOD 2026-01-14', as_of: '2026-01-14', status: 'frozen', source: 'auto_eod', created_at: '' },
          { id: 'snap-2', name: 'Still building', as_of: '2026-01-15', status: 'building', source: 'manual', created_at: '' },
        ],
        page: { has_more: false },
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('C11: a chosen snapshot locks the As-Of, rides on the request and names the result', async () => {
    await renderIrSwapAndSetup();
    const select = (await screen.findByTestId('pricing-snapshot')) as HTMLSelectElement;
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(2)); // live + the frozen one
    fireEvent.change(select, { target: { value: 'snap-1' } });
    const asOf = screen.getByLabelText('As-Of date') as HTMLInputElement;
    expect(asOf).toBeDisabled();
    expect(asOf.value).toBe('2026-01-14');

    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    fireEvent.click(priceButton);
    await waitFor(() => expect(priceIrSwapMock).toHaveBeenCalledOnce());
    const [request, asOfArg] = priceIrSwapMock.mock.calls[0] as [Record<string, unknown>, string];
    expect(request).toMatchObject({ market_snapshot_id: 'snap-1', as_of: '2026-01-14' });
    expect(asOfArg).toBe('2026-01-14');
    const chip = await screen.findByTestId('result-snapshot-chip');
    expect(chip).toHaveTextContent('EOD 2026-01-14');
    expect(chip).toHaveAttribute('href', '/market-data/snapshots/snap-1');
  });

  it('C12: live market data sends no snapshot id', async () => {
    await renderIrSwapAndSetup();
    await screen.findByTestId('pricing-snapshot');
    const priceButton = await screen.findByRole('button', { name: 'Price' });
    await waitFor(() => expect(priceButton).not.toBeDisabled());
    fireEvent.click(priceButton);
    await waitFor(() => expect(priceIrSwapMock).toHaveBeenCalledOnce());
    expect(priceIrSwapMock.mock.calls[0][0]).not.toHaveProperty('market_snapshot_id');
    await screen.findByText('Pricing results');
    expect(screen.queryByTestId('result-snapshot-chip')).not.toBeInTheDocument();
  });
});
