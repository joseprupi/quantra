// Market Data → Option sheets with the orchestrator stubbed per the shared
// contract: list + search + kind filter, the detail drawer
// (provenance, curve links, filter, expiries, first lines, rename, delete), New
// sheet from a pasted CSV (parse preview → save) and Generate synthetic
// (created; 503 generator unavailable). Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';

const { getMock, postMock, patchMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  patchMock: vi.fn(),
  deleteMock: vi.fn(),
}));
vi.mock('../../../lib/api/orchestrator', () => ({
  orchestratorGet: getMock,
  orchestratorPost: postMock,
  orchestratorPatch: patchMock,
  orchestratorDelete: deleteMock,
}));
vi.mock('../../../components/Header', () => ({ default: () => null }));
const CURVES = [
  { id: 'c-usd', name: 'USD OIS 2025-06-16', currency: 'USD', role: 'discount', reference_date: '2025-06-16', points: [{}] },
  { id: 'c-usd-future', name: 'USD OIS 2999-01-01', currency: 'USD', role: 'discount', reference_date: '2999-01-01', points: [{}] },
  { id: 'c-eur', name: 'EUR ESTR', currency: 'EUR', role: 'discount', reference_date: '2025-06-16', points: [{}] },
  { id: 'c-ah', name: 'Andreasen-Huge 2010 flat 0%', currency: 'USD', role: 'discount', reference_date: '2010-03-01', points: [{}] },
];
vi.mock('../../../lib/storage/curves', () => ({
  ensureCurvesLoaded: async () => CURVES,
  getSavedCurves: () => CURVES,
}));

import OptionSheetsPage from './OptionSheetsPage';

const ok = <T,>(data: T) => ({ ok: true as const, data, duration_ms: 1 });
const fail = (code: string, httpStatus: number, error = 'x') => ({ ok: false as const, envelope: { code, error }, httpStatus, duration_ms: 1 });

const SYN = {
  id: 's1',
  name: 'Index C (RUT-like)',
  kind: 'synthetic',
  underlying_id: 'INDEX_C',
  as_of_date: '2025-06-16',
  spot: 2500,
  spot_from: 'given',
  currency: 'USD',
  lines: 3,
  expiries: 2,
  strike_min: 2400,
  strike_max: 2600,
  provenance: { source: 'Quantra synthetic sheet', license: 'synthetic (Quantra)', generator: 'quantra_orchestrator.sheets.generator', model: 'Heston', regime: 'calm', seed: 7, parameters: { v0: 0.045 } },
  discount_curve_id: 'c-usd',
  dividend_curve_id: null,
  filter: null,
  created_at: '2026-11-12T10:00:00Z',
  updated_at: '2026-11-12T10:00:00Z',
  version: 1,
};
const PUB = {
  ...SYN,
  id: 'p1',
  name: 'Andreasen-Huge 2010 (published)',
  kind: 'published',
  underlying_id: 'AH2010',
  as_of_date: '2010-03-01',
  provenance: { source: 'Andreasen J., Huge B. (2010)', license: 'published table', citation: 'https://ssrn.com/abstract=1694972' },
  discount_curve_id: 'c-ah',
  filter: { max_relative_spread: 0.15 },
};
const QUOTES = [
  { expiry: '2025-07-18', strike: 2400, call_bid: 120, call_ask: 121, put_bid: 10, put_ask: 11 },
  { expiry: '2025-07-18', strike: 2500, call_bid: 60, call_ask: 61, put_bid: 50, put_ask: 51 },
  { expiry: '2025-09-19', strike: 2600, call_bid: 30, call_ask: 31, put_bid: 120, put_ask: 122 },
];
const BODY = { as_of_date: '2025-06-16', spot: { id: 'INDEX_C_SPOT', value: 2500 }, sheet: { underlying_id: 'INDEX_C', quotes: QUOTES } };

function stubList(items: unknown[]) {
  getMock.mockImplementation(async (path: string) => {
    if (path.startsWith('/v1/option-sheets?')) return ok({ items, page: { has_more: false } });
    if (path === '/v1/option-sheets/s1') return ok({ ...SYN, sheet: BODY });
    if (path === '/v1/option-sheets/p1') return ok({ ...PUB, sheet: BODY.sheet });
    if (path.endsWith('/versions')) return ok({ items: [] });
    return fail('not_found', 404);
  });
}

const renderPage = () => render(<MemoryRouter><OptionSheetsPage /></MemoryRouter>);

describe('Option sheets page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => cleanup());

  it('lists sheets with kind badges; search and kind filter', async () => {
    stubList([SYN, PUB]);
    renderPage();
    const table = await screen.findByTestId('os-table');
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    const row = screen.getByTestId('os-row-s1');
    expect(row).toHaveTextContent('Index C (RUT-like)');
    expect(row).toHaveTextContent('INDEX_C');
    expect(row).toHaveTextContent('2,500.00');
    expect(within(row).getByTestId('sheet-kind-badge')).toHaveTextContent('Synthetic');
    // the Curve column: the referenced discounting curve, linked
    expect(await within(row).findByTestId('os-curve-s1')).toHaveTextContent('USD OIS 2025-06-16');
    expect(within(row).getByTestId('os-curve-s1')).toHaveAttribute('href', '/curves/c-usd');
    expect(within(screen.getByTestId('os-row-p1')).getByTestId('sheet-kind-badge')).toHaveTextContent('Published');

    fireEvent.change(screen.getByTestId('os-kind-filter'), { target: { value: 'published' } });
    expect(screen.queryByTestId('os-row-s1')).toBeNull();
    expect(screen.getByTestId('os-count')).toHaveTextContent('1 sheet');
    fireEvent.change(screen.getByTestId('os-kind-filter'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('os-search'), { target: { value: 'rut' } });
    expect(screen.getByTestId('os-row-s1')).toBeInTheDocument();
    expect(screen.queryByTestId('os-row-p1')).toBeNull();
    // licensed copies never appear as a filter option when none exist
    expect(within(screen.getByTestId('os-kind-filter')).queryByText('Licensed copy')).toBeNull();
  });

  it('empty list: a create hint', async () => {
    stubList([]);
    renderPage();
    expect(await screen.findByText('No option sheets')).toBeInTheDocument();
  });

  it('drawer: provenance with citation link, curve links, filter, expiries, first lines, open link', async () => {
    stubList([SYN, PUB]);
    renderPage();
    fireEvent.click(await screen.findByTestId('os-row-p1'));
    const drawer = await screen.findByTestId('os-drawer');
    expect(within(drawer).getByTestId('os-citation')).toHaveAttribute('href', 'https://ssrn.com/abstract=1694972');
    await waitFor(() => expect(within(drawer).getByTestId('os-discount-curve')).toHaveTextContent('Andreasen-Huge 2010 flat 0%'));
    expect(within(drawer).getByTestId('os-discount-curve')).toHaveAttribute('href', '/curves/c-ah');
    expect(within(drawer).getByTestId('os-dividend-curve')).toHaveTextContent('none (implied from the quotes)');
    expect(within(drawer).getByTestId('os-curves')).toHaveTextContent('0.15');
    await waitFor(() => expect(within(drawer).getByTestId('os-expiries')).toHaveTextContent('2025-07-18: 2'));
    expect(within(drawer).getByTestId('os-expiries')).toHaveTextContent('2025-09-19: 1');
    expect(within(drawer).getByTestId('os-first-lines')).toHaveTextContent('First 3 lines');
    expect(within(drawer).getByTestId('os-open-workbench')).toHaveAttribute('href', '/vol-workbench?area=equity&sheet=p1');
  });

  it('drawer: rename PATCHes the name; delete asks then DELETEs', async () => {
    stubList([SYN]);
    patchMock.mockResolvedValue(ok({ ...SYN, name: 'Renamed' }));
    deleteMock.mockResolvedValue({ ok: true, data: undefined, duration_ms: 1 });
    renderPage();
    fireEvent.click(await screen.findByTestId('os-row-s1'));
    await screen.findByTestId('os-drawer');
    fireEvent.click(screen.getByTestId('os-rename'));
    fireEvent.change(screen.getByTestId('os-rename-input'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByTestId('os-rename-save'));
    await waitFor(() => expect(patchMock).toHaveBeenCalledWith('/v1/option-sheets/s1', { name: 'Renamed' }, { changeReason: undefined }));

    fireEvent.click(screen.getByTestId('os-delete'));
    expect(deleteMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('os-delete-yes'));
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/v1/option-sheets/s1'));
    expect(await screen.findByTestId('os-notice')).toHaveTextContent('Deleted “Index C (RUT-like)”.');
    expect(screen.queryByTestId('os-drawer')).toBeNull();
  });

  it('after a delete the notice restores the sheet (POST /{id}:restore)', async () => {
    stubList([SYN]);
    deleteMock.mockResolvedValue({ ok: true, data: undefined, duration_ms: 1 });
    postMock.mockResolvedValue(ok(SYN));
    renderPage();
    fireEvent.click(await screen.findByTestId('os-row-s1'));
    await screen.findByTestId('os-drawer');
    fireEvent.click(screen.getByTestId('os-delete'));
    fireEvent.click(screen.getByTestId('os-delete-yes'));
    fireEvent.click(await screen.findByTestId('os-restore'));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/v1/option-sheets/s1:restore', {}));
    expect(await screen.findByTestId('os-notice')).toHaveTextContent('Restored “Index C (RUT-like)”.');
    expect(screen.queryByTestId('os-restore')).toBeNull();
  });

  it('new sheet from a pasted CSV: parse preview, then save from the parse response', async () => {
    stubList([]);
    const parsed = { ...BODY, source: { lines: 3, source: 'pasted', license: 'user data', licensed: false }, licensed: false };
    postMock.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path === '/v1/option-quotes/sheet/parse') return ok(parsed);
      if (path === '/v1/option-sheets') return ok({ ...SYN, id: 'n1', name: body.name, kind: body.kind });
      throw new Error(path);
    });
    renderPage();
    await screen.findByText('No option sheets');
    fireEvent.click(screen.getByTestId('os-new'));
    fireEvent.change(screen.getByTestId('os-paste'), { target: { value: 'expiration,strike,option_type,bid_eod,ask_eod\n2025-07-18,2400,C,120,121' } });
    fireEvent.change(screen.getByTestId('os-quote-date'), { target: { value: '2025-06-16' } });
    fireEvent.change(screen.getByTestId('os-spot'), { target: { value: '2500' } });
    fireEvent.click(screen.getByTestId('os-read'));
    const preview = await screen.findByTestId('os-preview');
    expect(screen.getByTestId('os-preview-lines')).toHaveTextContent('3');
    expect(screen.getByTestId('os-preview-expiries')).toHaveTextContent('2');
    expect(preview).toHaveTextContent('INDEX_C');
    expect(postMock).toHaveBeenCalledWith('/v1/option-quotes/sheet/parse', expect.objectContaining({ csv: expect.stringContaining('2400'), quote_date: '2025-06-16', spot: 2500 }));

    fireEvent.change(screen.getByTestId('os-name'), { target: { value: 'My CSV sheet' } });
    fireEvent.click(screen.getByTestId('os-save'));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        '/v1/option-sheets',
        { name: 'My CSV sheet', kind: 'pasted', from_parse: parsed, currency: 'USD' },
        { changeReason: undefined },
      ),
    );
    expect(await screen.findByTestId('os-notice')).toHaveTextContent('Saved “My CSV sheet”.');
    expect(screen.queryByTestId('os-new-modal')).toBeNull();
  });

  it('a parse error is shown with its message and details (no internal code prefix)', async () => {
    stubList([]);
    postMock.mockResolvedValue({
      ok: false,
      envelope: { code: 'option_sheet_invalid', error: 'line 3: strike is not a number', details: [{ line: 3, field: 'strike' }] },
      httpStatus: 422,
      duration_ms: 1,
    });
    renderPage();
    await screen.findByText('No option sheets');
    fireEvent.click(screen.getByTestId('os-new'));
    fireEvent.change(screen.getByTestId('os-paste'), { target: { value: 'a,b\n1,x' } });
    fireEvent.click(screen.getByTestId('os-read'));
    const err = await screen.findByTestId('os-new-error');
    expect(err).toHaveTextContent('line 3: strike is not a number');
    expect(err).not.toHaveTextContent('option_sheet_invalid');
    expect(err).toHaveTextContent('line 3, field strike');
  });

  it('generate synthetic: pricing curve (currency, dated ≤ today) + dividend yield with the profile default', async () => {
    stubList([]);
    postMock.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path === '/v1/option-sheets/generate') return ok({ ...SYN, id: 'g1', name: body.name });
      throw new Error(path);
    });
    renderPage();
    await screen.findByText('No option sheets');
    fireEvent.click(screen.getByTestId('os-new'));
    fireEvent.click(screen.getByTestId('os-tab-generate'));
    expect(screen.getByTestId('os-gen-dividend-yield')).toHaveValue('1.5');
    fireEvent.change(screen.getByTestId('os-gen-profile'), { target: { value: 'index_a' } });
    expect(screen.getByTestId('os-gen-dividend-yield')).toHaveValue('1.3');
    fireEvent.change(screen.getByTestId('os-gen-regime'), { target: { value: 'stressed' } });
    fireEvent.change(screen.getByTestId('os-gen-seed'), { target: { value: '42' } });
    fireEvent.click(screen.getByTestId('os-gen-defects'));
    // no curve picked yet: Generate is off
    expect(screen.getByTestId('os-generate')).toBeDisabled();
    const select = (await screen.findByTestId('os-gen-curve')) as HTMLSelectElement;
    await waitFor(() => expect(select.querySelector('option[value="c-usd"]')).not.toBeNull());
    // USD curves only; the future-dated one greyed with the reason, the EUR one absent
    expect(select.querySelector('option[value="c-eur"]')).toBeNull();
    const future = select.querySelector('option[value="c-usd-future"]') as HTMLOptionElement;
    expect(future.disabled).toBe(true);
    expect(future.textContent).toContain('after today');
    fireEvent.change(select, { target: { value: 'c-usd' } });
    expect(screen.getByTestId('os-gen-sheet-date')).toHaveTextContent('The sheet will be dated 2025-06-16.');
    fireEvent.change(screen.getByTestId('os-gen-dividend-yield'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('os-generate'));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        '/v1/option-sheets/generate',
        {
          name: 'Index A (SPX-like), stressed, seed 42, with defects',
          profile: 'index_a',
          regime: 'stressed',
          seed: 42,
          defects: true,
          discount_curve_id: 'c-usd',
          currency: 'USD',
          dividend_yield: 0.02,
        },
      ),
    );
    expect(await screen.findByTestId('os-notice')).toHaveTextContent('Saved “Index A (SPX-like), stressed, seed 42, with defects”.');
  });

  it('generate on a EUR curve sends the sheet currency EUR (the server default is USD)', async () => {
    stubList([]);
    postMock.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path === '/v1/option-sheets/generate') return ok({ ...SYN, id: 'g2', name: body.name });
      throw new Error(path);
    });
    renderPage();
    await screen.findByText('No option sheets');
    fireEvent.click(screen.getByTestId('os-new'));
    fireEvent.click(screen.getByTestId('os-tab-generate'));
    const currency = (await screen.findByTestId('os-gen-currency')) as HTMLSelectElement;
    await waitFor(() => expect(currency.querySelector('option[value="EUR"]')).not.toBeNull());
    fireEvent.change(currency, { target: { value: 'EUR' } });
    const select = (await screen.findByTestId('os-gen-curve')) as HTMLSelectElement;
    await waitFor(() => expect(select.querySelector('option[value="c-eur"]')).not.toBeNull());
    fireEvent.change(select, { target: { value: 'c-eur' } });
    fireEvent.click(screen.getByTestId('os-generate'));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/v1/option-sheets/generate', expect.objectContaining({ discount_curve_id: 'c-eur', currency: 'EUR' })),
    );
  });

  it('generate: 503 generator unavailable shows the message, no error box', async () => {
    stubList([]);
    postMock.mockResolvedValue(fail('option_sheets_generator_unavailable', 503, 'QuantLib is not installed'));
    renderPage();
    await screen.findByText('No option sheets');
    fireEvent.click(screen.getByTestId('os-new'));
    fireEvent.click(screen.getByTestId('os-tab-generate'));
    const select = await screen.findByTestId('os-gen-curve');
    await waitFor(() => expect(select.querySelector('option[value="c-usd"]')).not.toBeNull());
    fireEvent.change(select, { target: { value: 'c-usd' } });
    fireEvent.click(screen.getByTestId('os-generate'));
    const msg = await screen.findByTestId('os-generator-unavailable');
    expect(msg).toHaveTextContent('The sheet generator is not installed on this deployment');
    expect(msg).toHaveTextContent('QuantLib is not installed');
    expect(screen.queryByTestId('os-new-error')).toBeNull();
  });

  it('licensed table answering 200: read-only rows per (underlying, quote date) with Open in Vol Workbench', async () => {
    const CAT = {
      licensed: true,
      items: [
        { underlying: 'SPX', underlying_id: 'SPX', quote_dates: [{ quote_date: '2026-10-22', roots: [{ root: 'SPX', rows: 100, expiries: 10, last_expiry: '2031-12-19' }, { root: 'SPXW', rows: 50, expiries: 20, last_expiry: '2027-01-29' }] }] },
        { underlying: 'NDX', underlying_id: 'NDX', quote_dates: [{ quote_date: '2026-10-22', roots: [{ root: 'NDX', rows: 30, expiries: 5, last_expiry: '2029-12-21' }] }] },
      ],
    };
    getMock.mockImplementation(async (path: string) => {
      if (path.startsWith('/v1/option-sheets?')) return ok({ items: [SYN], page: { has_more: false } });
      if (path === '/v1/option-quotes/underlyings') return ok(CAT);
      return fail('not_found', 404);
    });
    renderPage();
    const row = await screen.findByTestId('os-licensed-row-SPX-2026-10-22');
    expect(within(row).getByTestId('sheet-kind-badge')).toHaveAttribute('data-kind', 'licensed');
    expect(within(row).getByTestId('sheet-kind-badge')).toHaveTextContent(/licensed/i);
    expect(row).toHaveTextContent('option-quote table (licensed, internal use)');
    expect(row).toHaveTextContent('150');
    expect(row).toHaveTextContent('SPX, SPXW');
    const open = within(row).getByTestId('os-licensed-open-SPX-2026-10-22');
    expect(open).toHaveTextContent('Open in Vol Workbench');
    expect(open).toHaveAttribute('href', '/vol-workbench?area=equity&underlying=SPX&quote_date=2026-10-22&root=SPX&snapshot=eod');
    expect(screen.getByTestId('os-count')).toHaveTextContent('3 sheets');
    // read-only: clicking the row opens no drawer and no history/versions call
    fireEvent.click(row);
    expect(getMock.mock.calls.some(([p]) => String(p).includes('/versions'))).toBe(false);
    expect(within(row).queryByRole('button')).toBeNull();
    // the kind filter offers "licensed" and narrows to those rows
    fireEvent.change(screen.getByTestId('os-kind-filter'), { target: { value: 'licensed' } });
    expect(screen.queryByTestId('os-row-s1')).toBeNull();
    expect(screen.getByTestId('os-licensed-row-NDX-2026-10-22')).toBeInTheDocument();
    expect(screen.getByTestId('os-count')).toHaveTextContent('2 sheets');
    fireEvent.change(screen.getByTestId('os-kind-filter'), { target: { value: 'synthetic' } });
    expect(screen.queryByTestId('os-licensed-row-SPX-2026-10-22')).toBeNull();
    expect(screen.getByTestId('os-row-s1')).toBeInTheDocument();
  });

  it('licensed table 503: nothing added, no "licensed" kind option', async () => {
    getMock.mockImplementation(async (path: string) => {
      if (path.startsWith('/v1/option-sheets?')) return ok({ items: [SYN], page: { has_more: false } });
      if (path === '/v1/option-quotes/underlyings') return fail('option_quotes_unavailable', 503);
      return fail('not_found', 404);
    });
    renderPage();
    await screen.findByTestId('os-row-s1');
    await waitFor(() => expect(getMock).toHaveBeenCalledWith('/v1/option-quotes/underlyings', { quiet: true }));
    expect(screen.queryByTestId(/os-licensed-row-/)).toBeNull();
    expect(within(screen.getByTestId('os-kind-filter')).queryByText(/Licensed \(option-quote table\)/)).toBeNull();
    expect(screen.getByTestId('os-count')).toHaveTextContent('1 sheet');
  });
});
