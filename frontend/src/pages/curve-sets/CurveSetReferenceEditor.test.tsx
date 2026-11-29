import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const { saveCurveSetMock, orchestratorPostMock, quoteBookMock } = vi.hoisted(() => ({
  saveCurveSetMock: vi.fn(),
  orchestratorPostMock: vi.fn(),
  quoteBookMock: vi.fn(() => []),
}));

vi.mock('react-router-dom', () => ({
  useParams: () => ({ id: 'set-1' }),
  useNavigate: () => vi.fn(),
}));
vi.mock('../../components/Header', () => ({ default: () => null }));
vi.mock('../../components/curves/CurveChart', () => ({ default: () => null }));
vi.mock('../../components/curves/InflationCurveChart', () => ({ default: () => null }));
vi.mock('../../components/ui/BackLink', () => ({ default: () => null }));
vi.mock('../../hooks/useAsOfDate', () => ({
  useAsOfDate: () => ({ asOfDate: '2026-11-06', setAsOfDate: vi.fn() }),
}));

const curve = {
  id: 'c-1',
  name: 'EUR disc',
  currency: 'EUR',
  role: 'discount',
  day_counter: 'Actual365Fixed',
  interpolator: 'LogLinear',
  bootstrap_trait: 'Discount',
  reference_date: '2025-01-15',
  points: [
    { point_type: 'DepositHelper', point: { quote_id: 'EUR.DEPO.3M', tenor_number: 3, tenor_time_unit: 'Months' } },
  ],
  createdAt: '',
  updatedAt: '',
};

vi.mock('../../lib/storage/curveSets', () => ({
  getCurveSetById: () => ({
    id: 'set-1',
    name: 'Set',
    currency: 'EUR',
    as_of_date: '2025-01-15',
    curve_refs: [{ id: 'r1', curve_id: 'c-1', role: 'discount' }],
    quote_ids: [],
    createdAt: '',
    updatedAt: '',
  }),
  saveCurveSet: saveCurveSetMock,
}));
vi.mock('../../lib/storage/curves', () => ({
  getSavedCurves: () => [curve],
  getCurveById: () => curve,
}));
vi.mock('../../lib/storage/creditCurves', () => ({ getCreditCurves: () => [] }));
vi.mock('../../lib/storage/indices', () => ({
  indexStore: { getAll: vi.fn().mockResolvedValue([]) },
  storedToRateIndexDef: vi.fn(),
}));
// Browser storage must never be consulted for pricing inputs.
vi.mock('../../lib/storage/quoteBook', () => ({
  getQuoteBook: quoteBookMock,
  getLegacyFlatQuotes: quoteBookMock,
  getResolutionMode: () => 'latest',
  resolveQuoteValue: () => null,
}));
vi.mock('../../lib/api/orchestrator', () => ({ orchestratorPost: orchestratorPostMock }));

import CurveSetReferenceEditor from './CurveSetReferenceEditor';
import { getCurveSetById } from '../../lib/storage/curveSets';

/** The editor body is rendered by the shell with the loaded draft. */
function renderBody() {
  const onChange = vi.fn();
  render(<CurveSetReferenceEditor curveSet={getCurveSetById('set-1') as never} onChange={onChange} />);
  return onChange;
}

describe('CurveSetReferenceEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveCurveSetMock.mockResolvedValue(undefined);
    orchestratorPostMock.mockResolvedValue({ ok: true, duration_ms: 1, data: { results: [] } });
  });
  afterEach(() => cleanup());

  it('opening a set never rewrites its as-of date (no PATCH on load, no draft change)', async () => {
    const onChange = renderBody();
    expect(await screen.findByDisplayValue('2025-01-15')).toBeInTheDocument();
    expect(screen.getByTestId('curve-set-asof-hint')).toHaveTextContent('2026-11-06');
    await new Promise((r) => setTimeout(r, 20));
    expect(saveCurveSetMock).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('editing changes the draft only; nothing is saved until the shell saves', async () => {
    const onChange = renderBody();
    fireEvent.change(await screen.findByDisplayValue('2025-01-15'), { target: { value: '2025-01-16' } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ as_of_date: '2025-01-16' }));
    expect(saveCurveSetMock).not.toHaveBeenCalled();
  });

  it('preview sends quote ids unresolved (server resolves) and a tenor grid', async () => {
    renderBody();
    fireEvent.click(await screen.findByText('Bootstrap Environment'));
    await waitFor(() => expect(orchestratorPostMock).toHaveBeenCalledTimes(1));
    const [path, body] = orchestratorPostMock.mock.calls[0] as [string, any];
    expect(path).toBe('/v1/curve-preview');
    expect(body.pricing.as_of_date).toBe('2025-01-15');
    expect(JSON.stringify(body.pricing.curves)).toContain('EUR.DEPO.3M');
    expect(body.queries[0].grid.grid_type).toBe('TenorGrid');
    expect(body.queries[0].zero).toBeUndefined();
    expect(body.queries[0].fwd).toBeUndefined();
    expect(quoteBookMock).not.toHaveBeenCalled();
  });
});
