// The Quotes step on saved option sheets (contract stubbed): default source
// when the licensed table answers 503, `?sheet=` loads that sheet on mount,
// a visible list with Load per row gives an `entity` selection with its curve
// references and filter, a read paste
// ends with "Save as sheet" (creates the entity, the workbench switches to it).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import sheetExcerpt from './fixtures/synthetic_ndx_like_sheet_excerpt.json';

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }));
vi.mock('../../../../lib/api/orchestrator', () => ({ orchestratorGet: getMock, orchestratorPost: postMock }));

import QuotesPanel from './QuotesPanel';
import { filterSheets } from './SheetEntityPicker';
import { loadSheetEntity } from './sheetEntity';
import { initialQuotesTab, workbenchTableUrl } from './quotesSource';
import type { OptionSheetSummary } from '../../../../lib/api/optionSheets';

const ok = <T,>(data: T) => ({ ok: true as const, data, duration_ms: 1 });
const unavailable = { ok: false as const, envelope: { code: 'option_quotes_unavailable', error: 'no table' }, httpStatus: 503, duration_ms: 1 };

const SYN_B: OptionSheetSummary = {
  id: 'b1',
  name: 'Index B (NDX-like)',
  kind: 'synthetic',
  underlying_id: 'NDX_SYN',
  as_of_date: '2026-09-30',
  spot: 24000,
  spot_from: 'given',
  currency: 'USD',
  lines: sheetExcerpt.quotes.length,
  expiries: 2,
  strike_min: 1,
  strike_max: 2,
  provenance: { source: 'Quantra synthetic sheet', license: 'synthetic (Quantra)' },
  discount_curve_id: 'c-usd',
  dividend_curve_id: 'c-div',
  filter: { max_relative_spread: 0.15 },
  created_at: '2026-11-12T00:00:00Z',
  updated_at: '2026-11-12T00:00:00Z',
  version: 1,
};
const PUB: OptionSheetSummary = { ...SYN_B, id: 'p1', name: 'DAX 2002, Sepp (published)', kind: 'published', underlying_id: 'DAX2002', discount_curve_id: null, dividend_curve_id: null, filter: null };
const BODY = { as_of_date: '2026-09-30', spot: { id: 'NDX_SYN_SPOT', kind: 'Price', value: 24000, quote_type: 'Curve' }, sheet: sheetExcerpt };

function stub() {
  getMock.mockImplementation(async (path: string) => {
    if (path.startsWith('/v1/option-sheets?')) return ok({ items: [SYN_B, PUB], page: { has_more: false } });
    if (path === '/v1/option-sheets/b1/sheet') return ok(BODY);
    return unavailable;
  });
}

const renderAt = (url: string, onLoaded = vi.fn()) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <QuotesPanel loaded={null} onLoaded={onLoaded} />
    </MemoryRouter>,
  );

describe('saved option sheets in the Quotes step', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });
  afterEach(() => cleanup());

  it('is the default source without the licensed table; Load gives an entity selection', async () => {
    stub();
    const onLoaded = vi.fn();
    renderAt('/vol-workbench?area=equity', onLoaded);
    const list = await screen.findByTestId('eq-sheet-list');
    expect(screen.getByTestId('eq-no-licensed')).toHaveTextContent('load a saved sheet or paste one');
    // a visible list, not a collapsed select: one row per sheet with name, kind, underlying, as-of, lines
    expect(screen.queryByTestId('eq-sheet-select')).toBeNull();
    expect(list.querySelectorAll('tbody tr')).toHaveLength(2);
    const row = screen.getByTestId('eq-sheet-row-b1');
    expect(row).toHaveTextContent('Index B (NDX-like)');
    expect(row).toHaveTextContent('Synthetic');
    expect(row).toHaveTextContent('NDX_SYN');
    expect(row).toHaveTextContent('2026-09-30');
    expect(row).toHaveTextContent(String(sheetExcerpt.quotes.length));
    expect(row).not.toHaveAttribute('data-highlighted');
    expect(screen.queryByTestId('eq-mode-examples')).toBeNull();

    fireEvent.click(screen.getByTestId('eq-load-sheet-b1'));
    await waitFor(() => expect(onLoaded).toHaveBeenCalled());
    expect(getMock).toHaveBeenCalledWith('/v1/option-sheets/b1/sheet');
    const [selection, data] = onLoaded.mock.calls[0];
    expect(selection).toMatchObject({ kind: 'entity', id: 'b1', name: 'Index B (NDX-like)', sheetKind: 'synthetic', filter: { max_relative_spread: 0.15 } });
    expect(selection).toMatchObject({ discountCurveId: 'c-usd', dividendCurveId: 'c-div' });
    expect(selection.rates).toBeUndefined();
    expect(data.sheet.quotes).toHaveLength(sheetExcerpt.quotes.length);
    expect(data.licensed).toBe(false);
    expect(data.source.source).toBe('Quantra synthetic sheet');
    expect(postMock).not.toHaveBeenCalled();
  });

  it('?sheet=<id> loads that sheet on mount and highlights its row', async () => {
    stub();
    const onLoaded = vi.fn();
    renderAt('/vol-workbench?area=equity&sheet=b1', onLoaded);
    await waitFor(() => expect(onLoaded).toHaveBeenCalledTimes(1));
    expect(onLoaded.mock.calls[0][0]).toMatchObject({ kind: 'entity', id: 'b1' });
    expect(screen.getByTestId('eq-sheet-row-b1')).toHaveAttribute('data-highlighted', 'true');
    expect(screen.getByTestId('eq-sheet-row-p1')).not.toHaveAttribute('data-highlighted');
    await waitFor(() => expect(screen.getByTestId('eq-load-sheet-b1')).toHaveTextContent('Load'));
  });

  it('search narrows the list (the highlighted sheet stays)', async () => {
    stub();
    renderAt('/vol-workbench?area=equity&sheet=b1');
    const search = await screen.findByTestId('eq-sheet-search');
    fireEvent.change(search, { target: { value: 'dax' } });
    expect(screen.getByTestId('eq-sheet-row-p1')).toBeInTheDocument();
    expect(screen.getByTestId('eq-sheet-row-b1')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'nothing-matches' } });
    expect(screen.queryByTestId('eq-sheet-row-p1')).toBeNull();
  });

  it('filterSheets', () => {
    expect(filterSheets([SYN_B, PUB], 'dax').map((s) => s.id)).toEqual(['p1']);
    expect(filterSheets([SYN_B, PUB], 'published').map((s) => s.id)).toEqual(['p1']);
    expect(filterSheets([SYN_B, PUB], '').map((s) => s.id)).toEqual(['b1', 'p1']);
  });

  it('a read paste can be saved as a sheet; the workbench then works on the entity', async () => {
    getMock.mockImplementation(async (path: string) => {
      if (path.startsWith('/v1/option-sheets?')) return ok({ items: [], page: { has_more: false } });
      return unavailable;
    });
    const parsed = { ...BODY, source: { lines: sheetExcerpt.quotes.length, source: 'pasted', licensed: false }, licensed: false };
    postMock.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path === '/v1/option-quotes/sheet/parse') return ok(parsed);
      if (path === '/v1/option-sheets') return ok({ ...SYN_B, id: 'n1', name: body.name, kind: body.kind, discount_curve_id: null, dividend_curve_id: null, filter: null });
      throw new Error(path);
    });
    const onLoaded = vi.fn();
    renderAt('/vol-workbench?area=equity', onLoaded);
    expect(await screen.findByTestId('eq-paste')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('eq-paste'), { target: { value: JSON.stringify(sheetExcerpt) } });
    fireEvent.change(screen.getByTestId('eq-paste-spot'), { target: { value: '24000' } });
    fireEvent.click(screen.getByTestId('eq-parse-sheet'));
    await waitFor(() => expect(onLoaded).toHaveBeenCalledTimes(1));
    expect(onLoaded.mock.calls[0][0]).toMatchObject({ kind: 'pasted' });

    fireEvent.change(await screen.findByTestId('eq-save-sheet-name'), { target: { value: 'My pasted sheet' } });
    fireEvent.click(screen.getByTestId('eq-save-sheet'));
    await waitFor(() => expect(onLoaded).toHaveBeenCalledTimes(2));
    expect(postMock).toHaveBeenCalledWith('/v1/option-sheets', { name: 'My pasted sheet', kind: 'pasted', from_parse: parsed, currency: 'USD' }, { changeReason: undefined });
    expect(onLoaded.mock.calls[1][0]).toMatchObject({ kind: 'entity', id: 'n1', name: 'My pasted sheet', sheetKind: 'pasted' });
    expect(screen.queryByTestId('eq-save-sheet-row')).toBeNull();
  });

  it('no saved sheets and no table: paste, with a pointer to the Option sheets page', async () => {
    getMock.mockImplementation(async (path: string) => {
      if (path.startsWith('/v1/option-sheets?')) return ok({ items: [], page: { has_more: false } });
      return unavailable;
    });
    renderAt('/vol-workbench?area=equity');
    expect(await screen.findByTestId('eq-paste')).toBeInTheDocument();
    expect(screen.getByTestId('eq-no-licensed')).toHaveTextContent('No licensed quotes on this deployment; paste a sheet.');
    fireEvent.click(screen.getByTestId('eq-mode-saved'));
    expect(screen.getByTestId('eq-sheets-empty')).toHaveTextContent('Create one in Market Data → Option sheets');
  });
  it('loadSheetEntity by id: one GET /{id}/sheet, summary from its option_sheet', async () => {
    getMock.mockImplementation(async (path: string) => {
      if (path === '/v1/option-sheets/b1/sheet') return ok({ ...BODY, option_sheet: SYN_B });
      throw new Error(`unexpected GET ${path}`);
    });
    const res = await loadSheetEntity('b1');
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(res.ok && res.selection).toMatchObject({ kind: 'entity', id: 'b1', name: 'Index B (NDX-like)', sheetKind: 'synthetic' });
  });

  it('no licensed table: the table source is not offered', async () => {
    stub();
    renderAt('/vol-workbench?area=equity');
    expect(await screen.findByTestId('eq-no-licensed')).toBeInTheDocument();
    expect(screen.queryByTestId('eq-mode-table')).toBeNull();
    expect(screen.queryByText('Option-quote table')).toBeNull();
  });
});

const CATALOG = {
  licensed: true,
  items: [
    { underlying: 'SPX', underlying_id: 'SPX', quote_dates: [{ quote_date: '2026-10-22', roots: [{ root: 'SPX', rows: 10, expiries: 2, last_expiry: '2026-12-18' }] }] },
    {
      underlying: 'NDX',
      underlying_id: 'NDX',
      quote_dates: [
        { quote_date: '2026-10-21', roots: [{ root: 'NDX', rows: 5, expiries: 1, last_expiry: '2026-12-18' }] },
        { quote_date: '2026-10-22', roots: [{ root: 'NDX', rows: 8, expiries: 2, last_expiry: '2026-12-18' }, { root: 'NDXP', rows: 4, expiries: 1, last_expiry: '2026-11-20' }] },
      ],
    },
  ],
};

function stubWithTable(sheets: OptionSheetSummary[]) {
  getMock.mockImplementation(async (path: string) => {
    if (path.startsWith('/v1/option-sheets?')) return ok({ items: sheets, page: { has_more: false } });
    if (path === '/v1/option-sheets/b1/sheet') return ok(BODY);
    if (path === '/v1/option-quotes/underlyings') return ok(CATALOG);
    return unavailable;
  });
}

describe('Quotes step source tab with the licensed table', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });
  afterEach(() => cleanup());

  it('opens on Saved sheets when any saved sheet exists', async () => {
    stubWithTable([SYN_B, PUB]);
    renderAt('/vol-workbench?area=equity');
    expect(await screen.findByTestId('eq-sheet-list')).toBeInTheDocument();
    await screen.findByTestId('eq-mode-table');
    expect(screen.getByTestId('eq-sheet-list')).toBeInTheDocument();
  });

  it('opens on the table when no saved sheet exists', async () => {
    stubWithTable([]);
    renderAt('/vol-workbench?area=equity');
    expect(await screen.findByTestId('eq-load-sheet')).toBeInTheDocument();
    expect(screen.queryByTestId('eq-sheet-list')).toBeNull();
  });

  it('remembers the last tab; ?sheet= still opens Saved sheets', async () => {
    stubWithTable([SYN_B, PUB]);
    renderAt('/vol-workbench?area=equity');
    fireEvent.click(await screen.findByTestId('eq-mode-table'));
    expect(localStorage.getItem('quantra.ui.volWorkbench.quotesTab')).toBe('table');
    cleanup();
    renderAt('/vol-workbench?area=equity');
    expect(await screen.findByTestId('eq-load-sheet')).toBeInTheDocument();
    cleanup();
    const onLoaded = vi.fn();
    renderAt('/vol-workbench?area=equity&sheet=b1', onLoaded);
    await waitFor(() => expect(onLoaded).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('eq-sheet-list')).toBeInTheDocument();
  });

  it('a table selection in the URL opens the table with it preselected', async () => {
    stubWithTable([SYN_B]);
    renderAt('/vol-workbench?area=equity&underlying=NDX&quote_date=2026-10-22&root=NDXP&snapshot=1545');
    expect(await screen.findByTestId('eq-load-sheet')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('eq-root')).toHaveValue('NDXP'));
    expect(screen.getByTestId('eq-underlying')).toHaveValue('NDX');
    expect(screen.getByTestId('eq-quote-date')).toHaveValue('2026-10-22');
    const values = Array.from(document.querySelectorAll('select')).map((el) => (el as HTMLSelectElement).value);
    expect(values).toContain('1545');
  });
});

describe('initialQuotesTab', () => {
  it('sheet param > table param > remembered > saved if any > table > paste', () => {
    const base = { sheetParam: false, tableParam: false, remembered: null, savedCount: 0, tableAvailable: false };
    expect(initialQuotesTab({ ...base, sheetParam: true, tableParam: true, remembered: 'paste' })).toBe('saved');
    expect(initialQuotesTab({ ...base, tableParam: true, tableAvailable: true, remembered: 'paste' })).toBe('table');
    expect(initialQuotesTab({ ...base, remembered: 'paste', savedCount: 3 })).toBe('paste');
    expect(initialQuotesTab({ ...base, remembered: 'table', savedCount: 3 })).toBe('saved');
    expect(initialQuotesTab({ ...base, savedCount: 1, tableAvailable: true })).toBe('saved');
    expect(initialQuotesTab({ ...base, tableAvailable: true })).toBe('table');
    expect(initialQuotesTab(base)).toBe('paste');
    expect(workbenchTableUrl({ underlying: 'NDX', quoteDate: '2026-10-22', root: 'NDX' })).toBe('/vol-workbench?area=equity&underlying=NDX&quote_date=2026-10-22&root=NDX&snapshot=eod');
  });
});
