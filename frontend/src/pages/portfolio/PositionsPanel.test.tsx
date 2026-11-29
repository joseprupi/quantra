// Positions of a book: one page from the API (names, filters, paging), add
// from the pick dialog (server-side search, one bulk request), inline
// quantity edit, bulk remove.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { createFakePortfolioApi, type FakePortfolioApi } from '../../test/fakePortfolioApi';

const api = vi.hoisted(() => ({ current: null as unknown as FakePortfolioApi }));
vi.mock('../../lib/api/orchestrator', async orig => ({
  ...(await orig<typeof import('../../lib/api/orchestrator')>()),
  orchestratorGet: (p: string) => api.current.verbs.orchestratorGet(p),
  orchestratorPost: (p: string, b: unknown) => api.current.verbs.orchestratorPost(p, b),
  orchestratorPatch: (p: string, b: unknown) => api.current.verbs.orchestratorPatch(p, b),
  orchestratorDelete: (p: string) => api.current.verbs.orchestratorDelete(p),
}));

import PositionsPanel from './PositionsPanel';

const TRADES = [
  { product_kind: 'swaps_ir', id: 'rec-1', local_id: 'local-1', name: 'Example · EUR 5Y payer', external_id: 'IRS-1', currency: 'EUR', books: ['EUR swaps'] },
  { product_kind: 'swaps_ir', id: 'rec-2', local_id: 'local-2', name: 'Example · USD 10Y receiver', external_id: 'IRS-2', currency: 'USD', books: [] },
  { product_kind: 'cds', id: 'rec-3', local_id: 'local-3', name: 'Example · CDS 5Y', currency: 'EUR', books: [] },
  { product_kind: 'fx_forwards', id: 'fx-1', name: 'EURUSD 6M', currency: 'USD', books: [] },
];

afterEach(cleanup);
beforeEach(() => {
  api.current = createFakePortfolioApi();
  api.current.state.trades.push(...TRADES);
  const t = '2026-11-20T00:00:00Z';
  // An older position stores the trade's priced row; the API names it.
  api.current.state.positions.push({
    id: 'pos-a', book_id: 'eur', product_kind: 'swaps_ir', trade_id: 'priced-1', trade_name: 'Example · EUR 5Y payer', quantity: 1, external_id: 'MX-1', created_at: t, updated_at: t,
  });
});

const renderPanel = (onChanged = vi.fn()) =>
  render(
    <MemoryRouter>
      <PositionsPanel bookId="eur" bookName="EUR swaps" onChanged={onChanged} />
    </MemoryRouter>,
  );

describe('PositionsPanel', () => {
  it('names a position by the trade name the API gives, linked to the product page (which resolves row ids)', async () => {
    renderPanel();
    const row = await screen.findByTestId('position-row');
    await waitFor(() => expect(within(row).getByTestId('position-trade')).toHaveTextContent('Example · EUR 5Y payer'));
    expect(within(row).getByRole('link', { name: 'Example · EUR 5Y payer' })).toHaveAttribute('href', '/products/ir-swap/priced-1');
    expect(api.current.calls.find(c => c.path.startsWith('/v1/books/eur/positions'))?.path).toContain('limit=50');
    expect(row).toHaveTextContent('IR swap');
    expect(row).toHaveTextContent('MX-1');
  });

  it('adds picked trades in one request with the signed quantity', async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    renderPanel(onChanged);
    await screen.findByTestId('position-row');
    await user.click(screen.getByTestId('positions-add'));
    const dialog = await screen.findByTestId('pick-trades-dialog');
    await within(dialog).findAllByTestId('pick-trade');
    // The trade already held (the search row lists this book) cannot be picked twice.
    expect(within(dialog).getByRole('checkbox', { name: /EUR 5Y payer/ })).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: /USD 10Y receiver/ }));
    await user.click(within(dialog).getByRole('checkbox', { name: /CDS 5Y/ }));
    const qty = within(dialog).getByLabelText('Quantity for each');
    await user.clear(qty);
    await user.type(qty, '-2');
    await user.click(within(dialog).getByTestId('pick-trades-add'));
    await waitFor(() => expect(screen.getAllByTestId('position-row')).toHaveLength(3));
    const post = api.current.calls.find(c => c.method === 'POST')!;
    expect(post.path).toBe('/v1/books/eur/positions');
    expect(post.body).toEqual({
      positions: [
        { product_kind: 'swaps_ir', trade_id: 'rec-2', quantity: -2 },
        { product_kind: 'cds', trade_id: 'rec-3', quantity: -2 },
      ],
    });
    expect(onChanged).toHaveBeenCalled();
  });

  it('marks trades already in the book and filters by product and search', async () => {
    const user = userEvent.setup();
    api.current.state.positions[0].trade_id = 'rec-1';
    renderPanel();
    await screen.findByTestId('position-row');
    await user.click(screen.getByTestId('positions-add'));
    const dialog = await screen.findByTestId('pick-trades-dialog');
    await within(dialog).findAllByTestId('pick-trade');
    const held = within(dialog).getByRole('checkbox', { name: /EUR 5Y payer/ });
    expect(held).toBeDisabled();
    expect(held).toBeChecked();
    await user.selectOptions(within(dialog).getByLabelText('Product'), 'cds');
    await waitFor(() => expect(within(dialog).getAllByTestId('pick-trade')).toHaveLength(1));
    expect(api.current.calls.some(c => c.path.startsWith('/v1/trades/search') && c.path.includes('product_kind=cds'))).toBe(true);
    await user.selectOptions(within(dialog).getByLabelText('Product'), 'all');
    await user.type(within(dialog).getByTestId('pick-trades-search'), 'eurusd');
    await waitFor(() => expect(within(dialog).getAllByTestId('pick-trade').map(e => e.getAttribute('data-trade-name'))).toEqual(['EURUSD 6M']));
    expect(api.current.calls.some(c => c.path.startsWith('/v1/trades/search') && c.path.includes('q=eurusd'))).toBe(true);
  });

  it('saves a quantity edited inline', async () => {
    const user = userEvent.setup();
    renderPanel();
    const input = await screen.findByTestId('position-quantity');
    await user.clear(input);
    await user.type(input, '-3.5{Enter}');
    await waitFor(() => expect(api.current.calls.find(c => c.method === 'PATCH')).toMatchObject({ path: '/v1/positions/pos-a', body: { quantity: -3.5 } }));
    expect(input).toHaveValue('-3.5');
  });

  it('removes the ticked positions after a confirmation', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByTestId('position-row');
    expect(screen.getByTestId('positions-remove')).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Select every position on this page' }));
    await user.click(screen.getByTestId('positions-remove'));
    await user.click(screen.getByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(screen.getByTestId('positions-empty')).toBeInTheDocument());
    expect(api.current.calls.find(c => c.method === 'POST' && c.path.endsWith('/positions:remove'))?.body).toEqual({ position_ids: ['pos-a'] });
    expect(api.current.calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  it('searches and filters positions on the server and pages through them', async () => {
    const user = userEvent.setup();
    const t = '2026-11-20T00:00:00Z';
    for (let i = 0; i < 60; i++) {
      api.current.state.positions.push({
        id: `pos-${i}`, book_id: 'eur', product_kind: 'cds', trade_id: `cds-${i}`, trade_name: `CDS ${String(i).padStart(2, '0')}`, quantity: 1, created_at: t, updated_at: t,
      });
    }
    renderPanel();
    await waitFor(() => expect(screen.getAllByTestId('position-row')).toHaveLength(50));
    expect(screen.getByTestId('positions-range')).toHaveTextContent('1–50 of 61');
    await user.click(screen.getByTestId('positions-next'));
    await waitFor(() => expect(screen.getAllByTestId('position-row')).toHaveLength(11));
    expect(screen.getByTestId('positions-range')).toHaveTextContent('51–61 of 61');
    await user.type(screen.getByTestId('positions-search'), 'CDS 07');
    await waitFor(() => expect(screen.getAllByTestId('position-row')).toHaveLength(1));
    const listed = api.current.calls.filter(c => c.path.startsWith('/v1/books/eur/positions'));
    const last = listed[listed.length - 1];
    expect(last.path).toContain('q=CDS+07');
    expect(last.path).toContain('offset=0');
    await user.selectOptions(screen.getByTestId('positions-kind'), 'swaps_ir');
    await waitFor(() => expect(screen.getByTestId('positions-empty')).toHaveTextContent('No position matches.'));
  });
});
