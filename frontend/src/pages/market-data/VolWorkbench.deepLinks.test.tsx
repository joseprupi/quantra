// Vol workbench deep links from the Vol surfaces page: `?surface=<row id>`
// opens the same surface as its business id (and the address keeps the
// business id), a saved surface links back to Vol surfaces, the area switch
// and the "All saved surfaces" link are on top.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

vi.mock('../../components/Header', () => ({ default: () => null }));
vi.mock('react-plotly.js', () => ({ default: () => null }));
vi.mock('../../hooks/useAsOfDate', () => ({
  useAsOfDate: () => ({ asOfDate: '2025-01-15', setAsOfDate: vi.fn() }),
}));

const UUID = '55555555-5555-4555-8555-555555555555';
const EQUITY_SURFACE = {
  id: 'eq_demo',
  payload_type: 'BlackVolSpec',
  base: { shape: 'Constant', constant_vol: 0.2, reference_date: '2025-01-15' },
  strikes: [80, 100, 120],
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
};

vi.mock('../../lib/storage/volSurfaces', () => ({
  getVolSurfaces: () => [EQUITY_SURFACE],
  saveVolSurface: vi.fn(() => Promise.resolve()),
  deleteVolSurface: vi.fn(() => Promise.resolve()),
  exportVolSurfaces: vi.fn(() => '[]'),
  importVolSurfaces: vi.fn(() => []),
  volSurfaceUuid: (id: string) => (id === 'eq_demo' ? UUID : undefined),
  restoreVolSurface: vi.fn(() => Promise.resolve()),
  refreshVolSurfaces: vi.fn(() => Promise.resolve([EQUITY_SURFACE])),
}));
vi.mock('../../lib/storage/curveSets', () => ({
  getSavedCurveSets: () => [],
  resolveCurveSetCurves: () => [],
}));
vi.mock('../../lib/storage/indices', () => ({
  indexStore: { getAll: () => Promise.resolve([]) },
  storedToRateIndexDef: () => null,
}));
vi.mock('../../lib/api/orchestrator', () => ({
  orchestratorPost: vi.fn(() => Promise.resolve({ ok: true, data: { queries: [] }, duration_ms: 1 })),
  orchestratorGet: vi.fn(() => Promise.resolve({ ok: true, data: { items: [] }, duration_ms: 1 })),
  listSeries: () => Promise.resolve({ ok: true, data: { series: [], count: 0 }, duration_ms: 1 }),
}));

import VolWorkbench from './VolWorkbench';

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.search}</div>;
}

afterEach(cleanup);

describe('VolWorkbench deep links', () => {
  it('opens a surface named by its row id, keeps the business id in the address, links back to Vol surfaces', async () => {
    render(
      <MemoryRouter initialEntries={[`/vol-workbench?surface=${UUID}`]}>
        <VolWorkbench />
        <Where />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('surface=eq_demo'));
    expect(await screen.findByText(/Working on:/)).toHaveTextContent('eq_demo');
    expect(screen.getByTestId('surface-open-in-list')).toHaveAttribute('href', `/vol-surfaces/${UUID}`);
    expect(screen.queryByText(/Surface not found/)).not.toBeInTheDocument();
  });

  it('shows the area switch, the swaption pipeline over the saved surfaces and the link to every saved surface', async () => {
    render(
      <MemoryRouter initialEntries={['/vol-workbench']}>
        <VolWorkbench />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Swaption vol from a quote cube' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Saved surfaces' })).toBeInTheDocument();
    // The five steps, the same for both areas.
    expect(screen.getByTestId('sw-steps-input')).toHaveTextContent('1 Input');
    expect(screen.getByTestId('sw-steps-save')).toHaveTextContent('5 Save');
    expect(screen.getByTestId('vol-area-sampler')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('vol-area-sampler')).toHaveTextContent('Swaption');
    expect(screen.getByTestId('vol-area-equity')).toHaveTextContent('Equity');
    expect(screen.getByTestId('vol-workbench-all-surfaces')).toHaveAttribute('href', '/vol-surfaces');
  });
});
