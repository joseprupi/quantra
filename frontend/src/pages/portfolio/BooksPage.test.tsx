// Books tree: nesting, counts, expand/collapse, and the delete choice for a
// book that is not empty (refused unless the cascade is chosen).
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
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
vi.mock('../../components/Header', () => ({ default: () => null }));

import BooksPage from './BooksPage';

function seed() {
  const a = api.current;
  const t = '2026-11-20T00:00:00Z';
  a.state.books.push(
    { id: 'desk', name: 'Example · Rates desk', currency: 'EUR', parent_book_id: null, created_at: t, updated_at: t },
    { id: 'eur', name: 'Example · EUR', currency: 'EUR', parent_book_id: 'desk', created_at: t, updated_at: t, description: 'Seven example trades' },
    { id: 'empty', name: 'Empty book', currency: 'USD', parent_book_id: null, created_at: t, updated_at: t },
  );
  for (let i = 0; i < 7; i++) a.state.positions.push({ id: `p${i}`, book_id: 'eur', product_kind: 'swaps_ir', trade_id: `t${i}`, quantity: 1, created_at: t, updated_at: t });
}

afterEach(cleanup);
beforeEach(() => {
  api.current = createFakePortfolioApi();
  seed();
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <BooksPage />
    </MemoryRouter>,
  );

describe('BooksPage', () => {
  it('shows the tree with currencies and position counts', async () => {
    renderPage();
    const rows = await screen.findAllByTestId('book-row');
    expect(rows.map(r => r.getAttribute('data-book-name'))).toEqual(['Empty book', 'Example · Rates desk', 'Example · EUR']);
    const desk = rows[1];
    expect(within(desk).getByTestId('book-positions')).toHaveTextContent('0');
    expect(within(desk).getByTestId('book-total-positions')).toHaveTextContent('7');
    expect(within(rows[2]).getByTestId('book-positions')).toHaveTextContent('7');
    expect(screen.getByTestId('entity-list-count')).toHaveTextContent('3 books');
    expect(api.current.calls.some(c => c.path.startsWith('/v1/books?tree=true'))).toBe(true);
  });

  it('collapses and expands a branch', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findAllByTestId('book-row');
    await user.click(screen.getByRole('button', { name: 'Collapse Example · Rates desk' }));
    expect(screen.getAllByTestId('book-row')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Expand Example · Rates desk' }));
    expect(screen.getAllByTestId('book-row')).toHaveLength(3);
  });

  it('search keeps the parents of a match', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findAllByTestId('book-row');
    await user.type(screen.getByTestId('entity-list-search'), 'seven');
    expect(screen.getAllByTestId('book-row').map(r => r.getAttribute('data-book-name'))).toEqual(['Example · Rates desk', 'Example · EUR']);
  });

  it('deletes a book that is not empty only with the cascade choice', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findAllByTestId('book-row');
    await user.click(screen.getByRole('button', { name: 'Actions for Example · Rates desk' }));
    await user.click(screen.getByTestId('book-row-delete'));
    const dialog = screen.getByTestId('book-delete-dialog');
    expect(dialog).toHaveTextContent('1 sub-book');
    expect(dialog).toHaveTextContent('7 positions in the sub-books');
    expect(screen.getByTestId('book-delete-confirm')).toBeDisabled();
    await user.click(screen.getByTestId('book-delete-cascade'));
    await user.click(screen.getByTestId('book-delete-confirm'));
    await waitFor(() => expect(screen.getByTestId('deleted-notice')).toHaveTextContent('Deleted “Example · Rates desk”'));
    expect(api.current.calls.find(c => c.method === 'DELETE')?.path).toBe('/v1/books/desk?cascade=true');
    await waitFor(() => expect(screen.getAllByTestId('book-row')).toHaveLength(1));
  });

  it('deletes an empty book without the cascade', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findAllByTestId('book-row');
    await user.click(screen.getByRole('button', { name: 'Actions for Empty book' }));
    await user.click(screen.getByTestId('book-row-delete'));
    expect(screen.getByTestId('book-delete-dialog')).toHaveTextContent('The book is empty');
    await user.click(screen.getByTestId('book-delete-confirm'));
    await waitFor(() => expect(api.current.calls.find(c => c.method === 'DELETE')?.path).toBe('/v1/books/empty'));
  });
});
