import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('./orchestrator', async orig => ({
  ...(await orig<typeof import('./orchestrator')>()),
  orchestratorGet: (path: string) => get.fn(path),
}));

import {
  __resetTradeListModeForTests,
  listPositionsPage,
  listTradePage,
  normalizeTradeRow,
  rangeLabel,
  recordIdOfPricedRowName,
  searchTrades,
} from './tradeList';

const ok = <T,>(data: T) => ({ ok: true as const, data, duration_ms: 1 });
const params = (path: string) => new URLSearchParams(path.split('?')[1]);

beforeEach(() => {
  get.fn.mockReset();
  __resetTradeListModeForTests();
});

describe('normalizeTradeRow', () => {
  it('reads the summary shape', () => {
    const t = normalizeTradeRow({
      id: 'u-1',
      name: 'IRS-2026-000123',
      local_id: 'loc-1',
      external_id: 'MX-123',
      currency: 'EUR',
      notional: 25_000_000,
      start: '2026-01-05',
      maturity: '2031-01-05',
      updated_at: '2026-11-20T10:00:00Z',
      books: [{ id: 'b', name: 'EUR swaps' }],
    }, 'swaps_ir');
    expect(t).toMatchObject({ id: 'u-1', routeId: 'loc-1', name: 'IRS-2026-000123', externalId: 'MX-123', currency: 'EUR', notional: 25e6, maturity: '2031-01-05', books: ['EUR swaps'], kind: 'swaps_ir' });
  });

  it('reads a full portal-saved trade record (older servers): display name, route key, fields from the form', () => {
    const t = normalizeTradeRow({
      id: 'u-2',
      name: '1700000000_abc',
      request: {
        __wrapper__: true,
        local_id: '1700000000_abc',
        name: 'EUR 5Y payer',
        request: { swaps: [{ vanilla_swap: { fixed_leg: { notional: 1e6, currency: 'EUR', schedule: { effective_date: '2026-01-05', termination_date: '2031-01-05' } } } }] },
      },
    });
    expect(t).toMatchObject({ id: 'u-2', routeId: '1700000000_abc', name: 'EUR 5Y payer', notional: 1e6, currency: 'EUR', start: '2026-01-05', maturity: '2031-01-05' });
  });

  it('reads the server summary: display_name shown, stored name = route key, books with ids', () => {
    const t = normalizeTradeRow({
      product_kind: 'swaps_ir', id: 'u-4', name: '1700_abc', display_name: 'EUR 10Y payer', trade_ref: 'IRS-2026-000123', counterparty: 'Northwind Bank',
      currency: 'EUR', notional: 5e7, start_date: '2026-03-03', maturity_date: '2036-03-03', books: [{ id: 'b1', name: 'EUR swaps' }],
    });
    expect(t).toMatchObject({ kind: 'swaps_ir', routeId: '1700_abc', name: 'EUR 10Y payer', tradeRef: 'IRS-2026-000123', counterparty: 'Northwind Bank', start: '2026-03-03', maturity: '2036-03-03', books: ['EUR swaps'], bookIds: ['b1'] });
  });

  it('routes a plain row (API-made trade, commodity swap) by its row id', () => {
    expect(normalizeTradeRow({ id: 'u-3', name: 'Brent 1Y' })).toMatchObject({ routeId: 'u-3', name: 'Brent 1Y', books: [] });
  });

  it('knows the record a priced row belongs to', () => {
    expect(recordIdOfPricedRowName('loc-9 · priced')).toBe('loc-9');
    expect(recordIdOfPricedRowName('loc-9')).toBeNull();
  });
});

describe('listTradePage', () => {
  it('sends paging, search, filters, sort and the summary shape; reads the total', async () => {
    get.fn.mockResolvedValue(ok({ items: [{ id: 'a', name: 'A', currency: 'USD' }], page: { limit: 50, offset: 100, has_more: true, total: 28_500 } }));
    const res = await listTradePage('/v1/swaps/ir', {
      q: ' irs-2026 ',
      currency: 'USD',
      bookId: 'book-1',
      includeSubBooks: true,
      maturityFrom: '2030-01-01',
      maturityTo: '2035-12-31',
      createdFrom: '2025-01-01',
      sort: { key: 'maturity', dir: 'desc' },
      limit: 50,
      offset: 100,
    });
    const p = params(get.fn.mock.calls[0][0]);
    expect(get.fn.mock.calls[0][0].startsWith('/v1/swaps/ir?')).toBe(true);
    expect(Object.fromEntries(p)).toEqual({
      limit: '50', offset: '100', q: 'irs-2026', sort: '-maturity', fields: 'summary', book_id: 'book-1', include_sub_books: 'true',
      currency: 'USD', maturity_from: '2030-01-01', maturity_to: '2035-12-31', created_from: '2025-01-01',
    });
    expect(res.ok && res.data).toMatchObject({ total: 28_500, totalIsLowerBound: false, hasMore: true, filtersSupported: true, offset: 100 });
  });

  it('reads a lower-bound total', async () => {
    get.fn.mockResolvedValue(ok({ items: [], page: { has_more: true, total: 100_000, total_exact: false } }));
    const res = await listTradePage('/v1/swaps/ir', { limit: 50, offset: 0 });
    expect(res.ok && res.data).toMatchObject({ total: 100_000, totalIsLowerBound: true });
  });

  it('an older server (summary without names, no total): reads the page in full once and remembers', async () => {
    get.fn
      .mockResolvedValueOnce(ok({ items: [{ id: 'u', name: 'loc', request: {} }], page: { has_more: false } }))
      .mockResolvedValue(ok({ items: [{ id: 'u', name: 'loc', request: { __wrapper__: true, local_id: 'loc', name: 'Nice name' } }], page: { has_more: false } }));
    const first = await listTradePage('/v1/cds', { limit: 50, offset: 0 });
    expect(first.ok && first.data.items[0].name).toBe('Nice name');
    expect(first.ok && first.data.filtersSupported).toBe(false);
    expect(params(get.fn.mock.calls[1][0]).get('fields')).toBe('full');
    await listTradePage('/v1/cds', { limit: 50, offset: 50 });
    expect(get.fn).toHaveBeenCalledTimes(3);
    expect(params(get.fn.mock.calls[2][0]).get('fields')).toBe('full');
  });
});

describe('search and positions', () => {
  it('searches every product table', async () => {
    get.fn.mockResolvedValue(ok({ items: [{ product_kind: 'cds', id: 'c', name: 'CDS ACME 5Y' }], page: { total: 1, has_more: false } }));
    const res = await searchTrades({ q: 'acme', productKind: 'cds', limit: 20 });
    expect(get.fn.mock.calls[0][0]).toBe('/v1/trades/search?q=acme&product_kind=cds&limit=20');
    expect(res.ok && res.data.items[0]).toMatchObject({ kind: 'cds', name: 'CDS ACME 5Y' });
  });

  it('pages a book’s positions with filters', async () => {
    get.fn.mockResolvedValue(ok({ items: [], page: { limit: 200, offset: 200, has_more: false, total: 250 } }));
    const res = await listPositionsPage('b 1', { q: 'irs', currency: 'EUR', productKind: 'swaps_ir', limit: 200, offset: 200 });
    expect(get.fn.mock.calls[0][0]).toBe('/v1/books/b%201/positions?limit=200&offset=200&q=irs&currency=EUR&product_kind=swaps_ir');
    expect(res.ok && res.data).toMatchObject({ total: 250, filtersSupported: true });
  });

  it('labels a range', () => {
    expect(rangeLabel(0, 50, 28500, false)).toBe('1–50 of 28,500');
    expect(rangeLabel(100000, 50, 100000, true)).toBe('100,001–100,050 of 100,000+');
    expect(rangeLabel(50, 10, null, false)).toBe('51–60');
  });
});

describe('the release contract (summary line, picking, position sort)', () => {
  it('reads summary_line, trade_date and book_ids from a list row', () => {
    const t = normalizeTradeRow({
      product_kind: 'swaps_ir', id: 'u-9', name: 'r', display_name: 'EUR 5Y', summary_line: 'Payer 2.5% vs EURIBOR_6M',
      trade_date: '2026-11-18', books: [{ id: 'b1', name: 'EUR swaps' }], book_ids: ['b1'],
    });
    expect(t).toMatchObject({ summaryLine: 'Payer 2.5% vs EURIBOR_6M', tradeDate: '2026-11-18', bookIds: ['b1'], books: ['EUR swaps'] });
  });

  it('asks the search to leave out the trades a book holds', async () => {
    get.fn.mockResolvedValue(ok({ items: [], page: { limit: 50, offset: 0, has_more: false, total: 0, total_exact: true } }));
    await searchTrades({ q: 'acme', notInBookId: 'book-1' });
    expect(params(get.fn.mock.calls[0][0]).get('not_in_book_id')).toBe('book-1');
  });

  it('sends the position sort and sub-books flag', async () => {
    get.fn.mockResolvedValue(ok({ items: [], page: { limit: 50, offset: 0, has_more: false, total: 0, total_exact: true } }));
    await listPositionsPage('b', { limit: 50, offset: 0, includeSubBooks: true, sort: { key: 'maturity', dir: 'desc' } });
    const p = params(get.fn.mock.calls[0][0]);
    expect(p.get('sort')).toBe('-maturity');
    expect(p.get('include_sub_books')).toBe('true');
  });
});
