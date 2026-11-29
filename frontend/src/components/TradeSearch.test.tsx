import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import TradeSearch from './TradeSearch';
import type { FoundTrades } from '../lib/portfolio/products';

afterEach(cleanup);

const row = (kind: string, id: string, routeId: string, name: string) => ({
  id, kind: kind as never, routeId, name, tradeRef: null, externalId: null, counterparty: null, currency: 'EUR', notional: null, start: null, maturity: '2031-01-05', tradeDate: null, summaryLine: null, createdAt: null, updatedAt: null, books: [], bookIds: [],
});

describe('TradeSearch (header)', () => {
  it('searches trades by text and opens the chosen one with the keyboard', async () => {
    const user = userEvent.setup();
    const find = vi.fn(async (): Promise<FoundTrades> => ({
      items: [row('swaps_ir', 'u1', 'loc-1', 'IRS-2026-000123'), row('cds', 'u2', 'loc-2', 'CDS ACME 5Y'), row('fx_forwards', 'u3', 'u3', 'EURUSD 6M')],
      total: 3,
      hasMore: false,
      failed: [],
    }));
    const router = createMemoryRouter([{ path: '*', element: <TradeSearch find={find} /> }], { initialEntries: ['/'] });
    render(<RouterProvider router={router} />);
    await user.keyboard('{Control>}k{/Control}');
    expect(screen.getByTestId('trade-search-input')).toHaveFocus();
    await user.keyboard('acme');
    await waitFor(() => expect(screen.getAllByTestId('trade-search-result')).toHaveLength(3));
    expect(find).toHaveBeenLastCalledWith({ q: 'acme', limit: 8 });
    // FX forwards have their own page now, opened by row id.
    expect(screen.getByText('EURUSD 6M')).toBeInTheDocument();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(router.state.location.pathname).toBe('/products/cds/loc-2');
  });
});
