// The product list reads one page of summary rows from the API (never the
// whole table) and opens a trade by its route key.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

const calls = vi.hoisted(() => ({ get: [] as string[] }));
vi.mock('../Header', () => ({ default: () => null }));
vi.mock('../../lib/api/orchestrator', async orig => ({
  ...(await orig<typeof import('../../lib/api/orchestrator')>()),
  orchestratorGet: async (path: string) => {
    calls.get.push(path);
    if (path.startsWith('/v1/books')) return { ok: true, duration_ms: 0, data: [] };
    if (path.includes('deleted=only')) return { ok: true, duration_ms: 0, data: { items: [], page: { has_more: false } } };
    const q = new URLSearchParams(path.split('?')[1]);
    const offset = Number(q.get('offset'));
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(offset + i).padStart(12, '0')}`,
      local_id: `loc-${offset + i}`,
      name: `IRS-2026-${String(offset + i).padStart(6, '0')}`,
      external_id: `MX-${offset + i}`,
      currency: 'EUR',
      notional: 10_000_000,
      start: '2026-01-05',
      maturity: '2031-01-05',
      updated_at: '2026-11-20T10:00:00Z',
      books: ['EUR swaps'],
    }));
    return { ok: true, duration_ms: 0, data: { items, page: { limit: 50, offset, has_more: true, total: 15_000 } } };
  },
}));

import ProductListPage from './ProductListPage';
import { entityUi } from '../ui/entityUi';
import { createWrappedStore } from '../../lib/storage/wrappedStore';
import { makeFakeCrudClient } from '../../lib/storage/fakeCrudClient';

afterEach(() => {
  cleanup();
  calls.get.length = 0;
});

describe('ProductListPage', () => {
  it('shows one page of a 15,000-trade table from summary rows and opens a trade by its route key', async () => {
    const user = userEvent.setup();
    const store = createWrappedStore({ storageKey: 'x', client: makeFakeCrudClient(), deriveName: () => 'swap' });
    const router = createMemoryRouter(
      [
        {
          path: '/products/ir-swap',
          element: (
            <ProductListPage
              store={store}
              ui={entityUi.swap}
              subtitle="Swaps"
              basePath="/products/ir-swap"
              entityPath="/v1/swaps/ir"
              kind="swaps_ir"
              pricedIdKey="swapId"
              productSlug="ir-swaps"
              newLabel="New swap"
            />
          ),
        },
        { path: '/products/ir-swap/:id', element: <p>editor</p> },
      ],
      { initialEntries: ['/products/ir-swap'] },
    );
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(screen.getAllByTestId('entity-list-row')).toHaveLength(50));
    expect(screen.getByTestId('entity-list-count')).toHaveTextContent('15,000 IR swaps');
    const listCall = calls.get.find(p => p.startsWith('/v1/swaps/ir?'))!;
    expect(new URLSearchParams(listCall.split('?')[1]).get('fields')).toBe('summary');
    expect(new URLSearchParams(listCall.split('?')[1]).get('sort')).toBe('-updated_at');
    // One list call for the page: nothing reads the rest of the table.
    expect(calls.get.filter(p => p.startsWith('/v1/swaps/ir?') && !p.includes('deleted='))).toHaveLength(1);
    const first = screen.getAllByTestId('entity-list-row')[0];
    expect(first).toHaveTextContent('IRS-2026-000000');
    expect(first).toHaveTextContent('MX-0');
    expect(first).toHaveTextContent('10,000,000');
    expect(first).toHaveTextContent('2031-01-05');
    expect(first).toHaveTextContent('EUR swaps');
    expect(within(first).getByRole('link')).toHaveAttribute('href', '/products/ir-swap/loc-0');
    await user.click(first);
    expect(router.state.location.pathname).toBe('/products/ir-swap/loc-0');
  });
});
