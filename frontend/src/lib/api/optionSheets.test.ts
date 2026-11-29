// Option sheets client: list paging, the export fallback, and the pure
// helpers (stored-sheet quotes, lines per expiry, generator defaults).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('./orchestrator', () => ({
  orchestratorGet: getMock,
  orchestratorPost: vi.fn(),
  orchestratorPatch: vi.fn(),
  orchestratorDelete: vi.fn(),
}));

import {
  citationUrl,
  exportOptionSheet,
  linesPerExpiry,
  listAllOptionSheets,
  listQueryString,
  sheetFileName,
  sheetQuotes,
  GENERATOR_DEFAULT_DIVIDEND_YIELD,
} from './optionSheets';

const ok = <T,>(data: T) => ({ ok: true as const, data, duration_ms: 1 });
const notFound = { ok: false as const, envelope: { code: 'not_found', error: 'x' }, httpStatus: 404, duration_ms: 1 };
const row = (id: string) => ({ id, name: id, kind: 'synthetic', underlying_id: 'INDEX_C', as_of_date: '2025-06-16', spot: 2500, lines: 10, expiries: 2 });

describe('option sheets client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('list query string', () => {
    expect(listQueryString()).toBe('');
    expect(listQueryString({ kind: 'synthetic', underlying: 'INDEX_C', limit: 200, offset: 0 })).toBe('?kind=synthetic&underlying=INDEX_C&limit=200&offset=0');
    expect(listQueryString({ kind: '' })).toBe('');
  });

  it('lists every page', async () => {
    getMock
      .mockResolvedValueOnce(ok({ items: [row('a'), row('b')], page: { has_more: true } }))
      .mockResolvedValueOnce(ok({ items: [row('c')], page: { has_more: false } }));
    const res = await listAllOptionSheets();
    expect(res.ok && res.data.map((s) => s.id)).toEqual(['a', 'b', 'c']);
    expect(getMock.mock.calls.map((c) => c[0])).toEqual(['/v1/option-sheets?limit=200&offset=0', '/v1/option-sheets?limit=200&offset=2']);
  });

  it('export falls back to the full row when the export route is absent', async () => {
    getMock.mockResolvedValueOnce(notFound).mockResolvedValueOnce(ok({ ...row('a'), sheet: { quotes: [] } }));
    const res = await exportOptionSheet('a');
    expect(res.ok).toBe(true);
    expect(getMock.mock.calls.map((c) => c[0])).toEqual(['/v1/option-sheets/a/export', '/v1/option-sheets/a']);
  });

  it('quotes of a stored sheet, parse-shaped or bare; lines per expiry sorted', () => {
    const quotes = [
      { expiry: '2025-09-19', strike: 1 },
      { expiry: '2025-07-18', strike: 1 },
      { expiry: '2025-07-18', strike: 2 },
    ];
    expect(sheetQuotes({ quotes })).toHaveLength(3);
    expect(sheetQuotes({ as_of_date: 'x', sheet: { quotes } })).toHaveLength(3);
    expect(sheetQuotes(null)).toEqual([]);
    expect(linesPerExpiry(quotes)).toEqual([
      { expiry: '2025-07-18', lines: 2 },
      { expiry: '2025-09-19', lines: 1 },
    ]);
  });

  it('generator dividend-yield defaults per profile (the backend profiles)', () => {
    expect(GENERATOR_DEFAULT_DIVIDEND_YIELD).toEqual({ index_a: 0.013, index_b: 0.007, index_c: 0.015 });
  });

  it('citation url and file name', () => {
    expect(citationUrl('Andreasen, Huge (2010) https://ssrn.com/abstract=1694972.')).toBe('https://ssrn.com/abstract=1694972');
    expect(citationUrl('a book')).toBeNull();
    expect(sheetFileName('Index C (RUT-like), calm')).toBe('index_c_rut_like_calm.json');
  });
});
