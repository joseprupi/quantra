// Book editor: a sub-book draft from `?parent=`, the body it saves, the parent
// choices (a book cannot sit under itself or a book below it) and the
// positions section once saved.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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

import BookEditor, { bookBodyFromForm } from './BookEditor';

afterEach(cleanup);
beforeEach(() => {
  api.current = createFakePortfolioApi();
  const t = '2026-11-20T00:00:00Z';
  api.current.state.books.push(
    { id: 'desk', name: 'Rates desk', currency: 'EUR', parent_book_id: null, created_at: t, updated_at: t, version: 1 },
    { id: 'eur', name: 'EUR', currency: 'EUR', parent_book_id: 'desk', created_at: t, updated_at: t, version: 1 },
    { id: 'other', name: 'Other desk', currency: 'USD', parent_book_id: null, created_at: t, updated_at: t, version: 1 },
  );
});

const renderAt = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/portfolio/books" element={<p>list</p>} />
        <Route path="/portfolio/books/new" element={<BookEditor />} />
        <Route path="/portfolio/books/:id" element={<BookEditor />} />
      </Routes>
    </MemoryRouter>,
  );

describe('BookEditor', () => {
  it('bookBodyFromForm trims and sends null for empty optional fields', () => {
    expect(bookBodyFromForm({ name: ' A ', parent_book_id: '', currency: 'GBP', description: '  ', eod: false })).toEqual({
      name: 'A',
      parent_book_id: null,
      currency: 'GBP',
      description: null,
      eod: false,
    });
  });

  it('creates a sub-book of the book named in ?parent=', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books/new?parent=desk');
    await waitFor(() => expect(screen.getByTestId('book-parent')).toHaveValue('desk'));
    expect(screen.getByText('Save the book to add positions.')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('Name, e.g. Rates desk'), 'EUR swaps');
    await user.selectOptions(screen.getByTestId('book-currency'), 'USD');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.current.calls.find(c => c.method === 'POST')).toBeTruthy());
    expect(api.current.calls.find(c => c.method === 'POST')).toMatchObject({
      path: '/v1/books',
      body: { name: 'EUR swaps', parent_book_id: 'desk', currency: 'USD', description: null, eod: false },
    });
    expect(await screen.findByTestId('positions-add')).toBeInTheDocument();
  });

  it('flags a book for the end-of-day valuation', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books/desk');
    const eod = await screen.findByTestId('book-eod');
    await waitFor(() => expect(eod).not.toBeChecked());
    await user.click(eod);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.current.calls.find(c => c.method === 'PATCH')).toBeTruthy());
    expect(api.current.calls.find(c => c.method === 'PATCH')).toMatchObject({ path: '/v1/books/desk', body: { eod: true } });
  });

  it('cannot place a book under itself or a book below it', async () => {
    renderAt('/portfolio/books/desk');
    const select = await screen.findByTestId('book-parent');
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(4));
    const byValue = (v: string) => select.querySelector(`option[value="${v}"]`) as HTMLOptionElement;
    expect(byValue('desk').disabled).toBe(true);
    expect(byValue('eur').disabled).toBe(true);
    expect(byValue('other').disabled).toBe(false);
    expect(await screen.findByTestId('positions-empty')).toBeInTheDocument();
  });
});
