import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

vi.mock('../Header', () => ({ default: () => null }));
vi.mock('../../lib/api/portfolio', async orig => ({
  ...(await orig<typeof import('../../lib/api/portfolio')>()),
  listBookTree: () =>
    Promise.resolve({
      ok: true,
      duration_ms: 0,
      data: [
        { id: 'desk', name: 'Rates desk', parent_book_id: null, position_count: 0, created_at: '', updated_at: '' },
        { id: 'eur', name: 'EUR swaps', parent_book_id: 'desk', position_count: 3, created_at: '', updated_at: '' },
      ],
    }),
}));

import PagedEntityList, { __resetBookFilterCacheForTests, type PagedResult } from './PagedEntityList';
import { parseListUrl, writeListUrl } from './useListUrlState';
import type { TradeListQuery } from '../../lib/api/tradeList';

interface Row {
  id: string;
  name: string;
}

const TOTAL = 28_500;
/** A server holding 28,500 rows that answers one page. */
function fakeLoad() {
  return vi.fn(async (q: TradeListQuery): Promise<PagedResult<Row>> => {
    const matching = q.q ? 7 : TOTAL;
    const n = Math.max(0, Math.min(q.limit, matching - q.offset));
    return {
      items: Array.from({ length: n }, (_, i) => ({ id: `r${q.offset + i}`, name: `${q.q ? 'match' : 'trade'} ${q.offset + i}` })),
      hasMore: q.offset + n < matching,
      total: matching,
      totalIsLowerBound: false,
      filtersSupported: true,
    };
  });
}

function renderList(load: ReturnType<typeof fakeLoad>, url = '/trades') {
  const router = createMemoryRouter(
    [
      {
        path: '/trades',
        element: (
          <PagedEntityList<Row>
            title="Swaps"
            load={load}
            getId={r => r.id}
            getName={r => r.name}
            columns={[
              { key: 'name', header: 'Name', render: r => r.name, sortKey: 'name' },
              { key: 'mat', header: 'Maturity', render: () => '—', sortKey: 'maturity' },
            ]}
            rowHref={r => `/trades/${r.id}`}
            filters={['currency', 'book', 'maturity', 'created']}
            defaultSort={{ key: 'updated_at', dir: 'desc' }}
            noun={['swap', 'swaps']}
            testId="product-list"
          />
        ),
      },
      { path: '/trades/:id', element: <p data-testid="opened">opened</p> },
    ],
    { initialEntries: [url] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

const last = <T,>(xs: T[]): T => xs[xs.length - 1];

afterEach(cleanup);
beforeEach(() => __resetBookFilterCacheForTests());

describe('PagedEntityList', () => {
  it('renders one page of a 28,500-row table with the total, and pages on the server', async () => {
    const user = userEvent.setup();
    const load = fakeLoad();
    const router = renderList(load);
    await waitFor(() => expect(screen.getAllByTestId('entity-list-row')).toHaveLength(50));
    expect(screen.getByTestId('entity-list-count')).toHaveTextContent('28,500 swaps');
    expect(screen.getByTestId('paged-list-range')).toHaveTextContent('1–50 of 28,500');
    expect(screen.getByTestId('paged-list-page')).toHaveTextContent('Page 1 of 570');
    expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 50, offset: 0, sort: { key: 'updated_at', dir: 'desc' } }));

    await user.click(screen.getByTestId('paged-list-next'));
    await waitFor(() => expect(screen.getByTestId('paged-list-range')).toHaveTextContent('51–100 of 28,500'));
    expect(router.state.location.search).toBe('?page=2');

    await user.click(screen.getByTestId('paged-list-last'));
    await waitFor(() => expect(screen.getByTestId('paged-list-range')).toHaveTextContent('28,451–28,500 of 28,500'));
    expect(screen.getByTestId('paged-list-next')).toBeDisabled();

    await user.selectOptions(screen.getByTestId('paged-list-size'), '200');
    await waitFor(() => expect(screen.getAllByTestId('entity-list-row')).toHaveLength(200));
    expect(router.state.location.search).toBe('?size=200');
  });

  it('searches on the server (debounced), back on page 1, and says when nothing matches', async () => {
    const user = userEvent.setup();
    const load = fakeLoad();
    const router = renderList(load, '/trades?page=3');
    await waitFor(() => expect(screen.getByTestId('paged-list-range')).toHaveTextContent('101–150'));
    await user.type(screen.getByTestId('entity-list-search'), 'irs');
    await waitFor(() => expect(screen.getAllByTestId('entity-list-row')).toHaveLength(7));
    expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'irs', offset: 0 }));
    // One server call for the typed word, not one per key.
    expect(load.mock.calls.filter(c => c[0].q).map(c => c[0].q)).toEqual(['irs']);
    expect(router.state.location.search).toBe('?q=irs');
    expect(screen.getByTestId('entity-list-count')).toHaveTextContent('7 swaps match');
    await user.click(screen.getByTestId('filter-clear'));
    await waitFor(() => expect(screen.getByTestId('entity-list-count')).toHaveTextContent('28,500 swaps'));
  });

  it('sorts by a column on the server and keeps filters in the URL', async () => {
    const user = userEvent.setup();
    const load = fakeLoad();
    const router = renderList(load);
    await screen.findAllByTestId('entity-list-row');
    await user.click(screen.getByTestId('sort-maturity'));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ sort: { key: 'maturity', dir: 'asc' } })));
    await user.click(screen.getByTestId('sort-maturity'));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ sort: { key: 'maturity', dir: 'desc' } })));
    await user.selectOptions(screen.getByTestId('filter-currency'), 'EUR');
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ currency: 'EUR', offset: 0 })));
    await waitFor(() => expect(within(screen.getByTestId('filter-book')).getByText(/EUR swaps/)).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('filter-book'), 'desk');
    await user.click(await screen.findByTestId('filter-sub-books'));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ bookId: 'desk', includeSubBooks: true })));
    const sp = new URLSearchParams(router.state.location.search);
    expect(Object.fromEntries(sp)).toEqual({ sort: '-maturity', ccy: 'EUR', book: 'desk', sub: '1' });
  });

  it('restores its state from the URL (a bookmark)', async () => {
    const load = fakeLoad();
    renderList(load, '/trades?q=abc&ccy=usd&mfrom=2030-01-01&mto=bad&sort=notional&page=2&size=200');
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(load.mock.calls[0][0]).toEqual(
      expect.objectContaining({ q: 'abc', currency: 'USD', maturityFrom: '2030-01-01', sort: { key: 'notional', dir: 'asc' }, limit: 200, offset: 200 }),
    );
    expect(load.mock.calls[0][0].maturityTo).toBeUndefined();
    expect(screen.getByTestId('entity-list-search')).toHaveValue('abc');
    // Page 2 of 7 matches is past the end: the list goes to the last page.
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 })));
    expect(screen.getAllByTestId('entity-list-row')).toHaveLength(7);
  });

  it('is keyboard friendly: / focuses the search, arrows move, Enter opens, ] pages', async () => {
    const user = userEvent.setup();
    const load = fakeLoad();
    const router = renderList(load);
    await screen.findAllByTestId('entity-list-row');
    await user.keyboard(']');
    await waitFor(() => expect(router.state.location.search).toBe('?page=2'));
    await waitFor(() => expect(screen.getByTestId('paged-list-range')).toHaveTextContent('51–100'));
    await user.keyboard('/');
    expect(screen.getByTestId('entity-list-search')).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getAllByTestId('entity-list-row')[0]).toHaveFocus();
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/trades/r51'));
  });

  it('says so when the server does not search or count', async () => {
    const load = vi.fn(async (): Promise<PagedResult<Row>> => ({ items: [{ id: 'a', name: 'A' }], hasMore: false, total: null, totalIsLowerBound: false, filtersSupported: false }));
    renderList(load as never);
    expect(await screen.findByTestId('paged-list-no-filters')).toBeInTheDocument();
    expect(screen.getByTestId('paged-list-range')).toHaveTextContent('1–1');
  });
});

describe('list URL state', () => {
  it('round-trips and leaves defaults out', () => {
    const def = { key: 'updated_at' as const, dir: 'desc' as const };
    const state = parseListUrl(new URLSearchParams('q=x&ccy=eur&book=b&sub=1&cfrom=2025-01-01&sort=-notional&page=4&size=200&other=keep'), def);
    expect(state).toMatchObject({ q: 'x', currency: 'EUR', bookId: 'b', includeSubBooks: true, createdFrom: '2025-01-01', sort: { key: 'notional', dir: 'desc' }, page: 4, size: 200 });
    const back = writeListUrl(new URLSearchParams('other=keep'), state, def);
    expect(Object.fromEntries(back)).toEqual({ other: 'keep', q: 'x', ccy: 'EUR', book: 'b', sub: '1', cfrom: '2025-01-01', sort: '-notional', page: '4', size: '200' });
    expect(writeListUrl(new URLSearchParams(), { ...state, q: '', currency: undefined, bookId: undefined, createdFrom: undefined, sort: def, page: 1, size: 50 }, def).toString()).toBe('');
    expect(parseListUrl(new URLSearchParams('sort=bogus&page=-3&size=7'), def)).toMatchObject({ sort: def, page: 1, size: 50 });
  });
});

describe('PagedEntityList inside another page', () => {
  it('embedded: no title, its own sort keys and extra filters, rows without a target do not open', async () => {
    const user = userEvent.setup();
    const load = fakeLoad();
    const onClear = vi.fn();
    const router = createMemoryRouter(
      [
        {
          path: '/run',
          element: (
            <PagedEntityList<Row>
              title="Results"
              embedded
              load={load}
              getId={r => r.id}
              getName={r => r.name}
              columns={[
                { key: 'name', header: 'Trade', render: r => r.name },
                { key: 'npv', header: 'NPV', render: () => '0', sortKey: 'npv' },
              ]}
              rowHref={r => (r.id === 'r0' ? undefined : `/trades/${r.id}`)}
              sortKeys={['seq', 'npv']}
              search={false}
              extraFilters={<span data-testid="extra">status</span>}
              extraFiltered
              onClearExtraFilters={onClear}
              noun={['result', 'results']}
              testId="run-results"
            />
          ),
        },
        { path: '/trades/:id', element: <p data-testid="opened">opened</p> },
      ],
      { initialEntries: ['/run?sort=-npv'] },
    );
    render(<RouterProvider router={router} />);
    expect(await screen.findByTestId('run-results-embedded')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Results' })).toBeNull();
    expect(screen.queryByTestId('entity-list-search')).toBeNull();
    expect(screen.getByTestId('extra')).toBeInTheDocument();
    // A sort key of this list (not a trade key) is read from the URL.
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(last(load.mock.calls)[0].sort).toEqual({ key: 'npv', dir: 'desc' });
    expect(screen.getByTestId('sort-npv').closest('th')).toHaveAttribute('aria-sort', 'descending');
    const rows = await screen.findAllByTestId('entity-list-row');
    expect(within(rows[0]).queryByRole('link')).toBeNull();
    await user.click(rows[0]);
    expect(screen.queryByTestId('opened')).toBeNull();
    // The extra filters count as filtering: Clear filters clears them too.
    await user.click(screen.getByTestId('filter-clear'));
    expect(onClear).toHaveBeenCalled();
    await user.click(screen.getAllByTestId('entity-list-row')[1]);
    expect(await screen.findByTestId('opened')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/trades/r1');
  });
});
