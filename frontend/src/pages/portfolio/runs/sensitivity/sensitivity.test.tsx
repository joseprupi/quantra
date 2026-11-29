// Stored trade blocks and sensitivity runs on an in-memory API shaped as the
// backend contract: the Sensitivities dialog (body, curve filter from the
// preview, scenario count and the cap before starting, 422 for too many
// scenarios), the sensitivity run page (KPIs, ladders in maturity
// order with the parallel sum, breakdown, trades with the drawer, refusals,
// export, cancel), the book's trade blocks (status, Build → the run), the
// block timing on a valuation run, and the run kinds in the runs list.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { createFakeSensitivityApi, seedSensitivity, type FakeSensitivityApi } from '../../../../test/fakeSensitivityApi';
import { makeTrades } from '../../../../test/fakeRunsApi';
import { __resetSnapshotCacheForTests } from '../../../../components/products/MarketSnapshotSelect';
import { __resetBookFilterCacheForTests } from '../../../../components/entity/PagedEntityList';

const api = vi.hoisted(() => ({ current: null as unknown as FakeSensitivityApi }));
vi.mock('../../../../lib/api/orchestrator', async orig => ({
  ...(await orig<typeof import('../../../../lib/api/orchestrator')>()),
  orchestratorGet: (p: string) => api.current.verbs.orchestratorGet(p),
  orchestratorPost: (p: string, b: unknown) => api.current.verbs.orchestratorPost(p, b),
  orchestratorPatch: (p: string, b: unknown) => api.current.verbs.orchestratorPatch(p, b),
  orchestratorDelete: (p: string) => api.current.verbs.orchestratorDelete(p),
  orchestratorDownload: (p: string, f: string) => api.current.verbs.orchestratorDownload(p, f),
}));
vi.mock('../../../../components/Header', () => ({ default: () => null }));
vi.mock('react-plotly.js', () => ({
  default: ({ data }: { data: Array<{ x?: unknown[]; y?: unknown[] }> }) => <div data-testid="plot" data-x={JSON.stringify(data?.[0]?.x ?? [])} data-y={JSON.stringify(data?.[0]?.y ?? [])} />,
}));

import BooksPage from '../../BooksPage';
import BookEditor from '../../BookEditor';
import RunDetail from '../RunDetail';
import RunsPage from '../RunsPage';
import { act } from '@testing-library/react';
import { TECHNICAL_DETAILS_KEY, writeShowTechnicalDetails } from '../../../../lib/portfolio/technicalDetails';

const T = '2026-11-20T00:00:00Z';

function seed() {
  const a = api.current;
  a.state.books.push(
    { id: 'desk', name: 'Example · Rates desk', currency: 'EUR', parent_book_id: null, created_at: T, updated_at: T, version: 1 },
    { id: 'eur', name: 'Example · EUR swaps', currency: 'EUR', parent_book_id: 'desk', created_at: T, updated_at: T, version: 1 },
    { id: 'bonds', name: 'Example · Bonds', currency: 'EUR', parent_book_id: 'desk', created_at: T, updated_at: T, version: 1 },
  );
  const trades = makeTrades(6);
  for (const t of trades) a.state.positions.push({ id: `pos-${t.trade_id}`, book_id: t.book_id, product_kind: t.product_kind as never, trade_id: t.trade_id, quantity: 1, created_at: T, updated_at: T });
  a.state.snapshots.push(
    { id: 'snap-old', name: 'EOD 2026-11-18', as_of: '2026-11-18', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T } as never,
    { id: 'snap-new', name: 'EOD 2026-11-19', as_of: '2026-11-19', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T } as never,
  );
  a.state.items['snap-new'] = [
    { kind: 'curve', id: 'c-eur', version: 3, name: 'EUR ESTR (books)' },
    { kind: 'curve', id: 'c-usd', version: 1, name: 'USD SOFR (books)' },
    { kind: 'index', id: 'i1', version: 1, name: 'ESTR' },
  ];
  a.runState.trades = trades;
  a.sens.blocks.desk = { book_id: 'desk', mode: 'store', trades: 6, current: 3, stale: 1, missing: 2, bytes: 4_200, schema_key: 'engine-0.17.3|fb|b', last_built_at: T, by_product: [{ product_kind: 'swaps_ir', trades: 6, current: 3, stale: 1, missing: 2, bytes: 4_200 }] };
  seedSensitivity(a);
}

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname + loc.search}</div>;
}

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/portfolio/books" element={<BooksPage />} />
        <Route path="/portfolio/books/:id" element={<BookEditor />} />
        <Route path="/portfolio/runs" element={<RunsPage />} />
        <Route path="/portfolio/runs/:id" element={<RunDetail />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );

beforeEach(() => {
  __resetSnapshotCacheForTests();
  __resetBookFilterCacheForTests();
  api.current = createFakeSensitivityApi();
  seed();
  window.localStorage.removeItem(TECHNICAL_DETAILS_KEY);
});
afterEach(cleanup);

const posts = (path: string) => api.current.calls.filter(c => c.method === 'POST' && c.path === path);

async function openBookMenu(user: ReturnType<typeof userEvent.setup>, item: string) {
  const desk = (await screen.findAllByTestId('book-row')).find(r => r.getAttribute('data-book-name') === 'Example · Rates desk')!;
  await user.click(within(desk).getByRole('button', { name: 'Actions for Example · Rates desk' }));
  await user.click(screen.getByTestId(item));
}

describe('Sensitivities dialog', () => {
  it('queues a per-quote run on the latest covering snapshot with a 1 bp bump, then opens it', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    await openBookMenu(user, 'book-row-sensitivities');
    const dialog = await screen.findByTestId('sensitivities-dialog');
    await waitFor(() => expect(within(dialog).getByTestId('sensitivities-snapshot')).toHaveValue('snap-new'));
    expect(within(dialog).getByTestId('sensitivities-mode-per_quote')).toBeChecked();
    expect(within(dialog).getByTestId('sensitivities-bump')).toHaveValue('1');
    await user.click(within(dialog).getByTestId('sensitivities-submit'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/\/portfolio\/runs\/sens-\d+/));
    expect(posts('/v1/runs')[0].body).toEqual({
      kind: 'sensitivity',
      book_id: 'desk',
      market_snapshot_id: 'snap-new',
      sensitivity: { bump_bp: 1, mode: 'per_quote', curve_ids: null },
    });
  });

  it('sends the parallel mode, the bump and the chosen curves; refuses a zero bump', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    await openBookMenu(user, 'book-row-sensitivities');
    const dialog = await screen.findByTestId('sensitivities-dialog');
    await waitFor(() => expect(within(dialog).getByTestId('sensitivities-snapshot')).toHaveValue('snap-new'));
    const bump = within(dialog).getByTestId('sensitivities-bump');
    await user.clear(bump);
    await user.type(bump, '0');
    expect(within(dialog).getByTestId('sensitivities-submit')).toBeDisabled();
    await user.clear(bump);
    await user.type(bump, '-2.5');
    await user.click(within(dialog).getByTestId('sensitivities-mode-parallel'));
    await user.click(within(dialog).getByTestId('sensitivities-only-some'));
    expect(within(dialog).getByTestId('sensitivities-submit')).toBeDisabled();
    const curves = await within(dialog).findAllByTestId('sensitivities-curve');
    // The curves the book uses (from the preview), by name.
    expect(curves.map(c => c.getAttribute('data-curve-name'))).toEqual(['EUR ESTR (books)', 'USD SOFR (books)']);
    await user.click(curves[1]);
    await waitFor(() => expect(within(dialog).getByTestId('sensitivities-preview')).toHaveAttribute('data-scenarios', '1'));
    await user.click(within(dialog).getByTestId('sensitivities-submit'));
    await waitFor(() => expect(posts('/v1/runs')).toHaveLength(1));
    expect(posts('/v1/runs')[0].body).toMatchObject({ sensitivity: { bump_bp: -2.5, mode: 'parallel', curve_ids: ['c-usd'] } });
  });

  it('offers only the curves the book uses and counts the scenarios before starting', async () => {
    const user = userEvent.setup();
    // A curve the snapshot pins but no position of the book reads.
    api.current.state.items['snap-new'].push({ kind: 'curve', id: 'c-gbp', version: 1, name: 'GBP SONIA (unused)' } as never);
    renderAt('/portfolio/books');
    await openBookMenu(user, 'book-row-sensitivities');
    const dialog = await screen.findByTestId('sensitivities-dialog');
    const line = await within(dialog).findByTestId('sensitivities-preview');
    expect(line).toHaveTextContent('7 quotes to bump over 2 curves (1 cannot be bumped), limit 500.');
    const previews = posts('/v1/runs/sensitivity-preview');
    expect(previews[previews.length - 1].body).toEqual({ book_id: 'desk', market_snapshot_id: 'snap-new', include_sub_books: true, sensitivity: { bump_bp: 1, mode: 'per_quote', curve_ids: null } });
    await user.click(within(dialog).getByTestId('sensitivities-only-some'));
    const rows = await within(dialog).findAllByTestId('sensitivities-curve-row');
    expect(rows.map(r => r.textContent)).toEqual([expect.stringContaining('EUR ESTR (books)'), expect.stringContaining('USD SOFR (books)')]);
    expect(rows[1]).toHaveTextContent('3 quotes, 1 not bumpable · 3 positions');
    expect(within(dialog).queryByText(/GBP SONIA/)).not.toBeInTheDocument();
    await user.click(within(dialog).getAllByTestId('sensitivities-curve')[0]);
    await waitFor(() => expect(within(dialog).getByTestId('sensitivities-preview')).toHaveTextContent('4 quotes to bump over 1 curve'));
    expect(posts('/v1/runs')).toHaveLength(0);
  });

  it('shows too many scenarios before starting, with the count and the limit', async () => {
    api.current.sens.maxScenarios = 3;
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    await openBookMenu(user, 'book-row-sensitivities');
    const dialog = await screen.findByTestId('sensitivities-dialog');
    const over = await within(dialog).findByTestId('sensitivities-preview-over');
    expect(over).toHaveTextContent('Too many to bump: 7 quotes to bump over 2 curves (1 cannot be bumped), limit 3.');
    expect(within(dialog).getByTestId('sensitivities-submit')).toBeDisabled();
    // Parallel = one scenario per curve: under the limit.
    await user.click(within(dialog).getByTestId('sensitivities-mode-parallel'));
    await waitFor(() => expect(within(dialog).queryByTestId('sensitivities-preview-over')).not.toBeInTheDocument());
    expect(within(dialog).getByTestId('sensitivities-preview')).toHaveTextContent('2 curves to shift, limit 3.');
    expect(within(dialog).getByTestId('sensitivities-submit')).not.toBeDisabled();
  });

  it('still shows the 422 for too many scenarios when the run is refused', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    await openBookMenu(user, 'book-row-sensitivities');
    const dialog = await screen.findByTestId('sensitivities-dialog');
    await within(dialog).findByTestId('sensitivities-preview');
    // The cap moved between the preview and the run.
    api.current.sens.maxScenarios = 3;
    await user.click(within(dialog).getByTestId('sensitivities-submit'));
    const box = await within(dialog).findByTestId('sensitivities-too-many');
    expect(box).toHaveTextContent('Too many quotes to bump: 7 over 2 curves (the limit is 3).');
    expect(screen.getByTestId('where')).toHaveTextContent('/portfolio/books');
  });
});

async function startSensitivity(mode: 'per_quote' | 'parallel' = 'per_quote') {
  const res = await api.current.verbs.orchestratorPost('/v1/runs', { kind: 'sensitivity', book_id: 'desk', market_snapshot_id: 'snap-new', sensitivity: { bump_bp: 1, mode, curve_ids: null } });
  if (!res.ok) throw new Error('queue failed');
  return (res.data as { id: string }).id;
}

describe('Sensitivity run page', () => {
  it('follows the run to done and shows the KPIs, a ladder per curve in maturity order, and the execution figures only in Diagnostics', async () => {
    const user = userEvent.setup();
    api.current.runState.step = 2;
    const id = await startSensitivity();
    renderAt(`/portfolio/runs/${id}`);
    expect(await screen.findByTestId('run-title')).toHaveTextContent('Sensitivities of Example · Rates desk');
    expect(screen.getByTestId('sensitivity-settings')).toHaveTextContent('Sensitivity per 1 bp, by curve and maturity · every curve the book uses');
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'done'), { timeout: 8000 });
    await waitFor(() => expect(screen.getByTestId('sensitivity-scenarios')).toHaveTextContent('6 of 7'));
    expect(screen.getByTestId('sensitivity-bumped').parentElement).toHaveTextContent('1 could not be bumped');
    expect(screen.getByTestId('sensitivity-base-npv')).toHaveTextContent('3,000.00 EUR');
    // Nothing technical on the main view.
    expect(screen.getByTestId('sensitivity-kpis')).not.toHaveTextContent(/patched|rebuilt|decode|assembly|block|Engine requests/i);
    expect(screen.queryByTestId('sensitivity-tab-diagnostics')).toBeNull();
    expect(screen.getByTestId('sensitivity-tab-ladders')).toHaveTextContent('By curve and maturity');

    await waitFor(() => expect(screen.getAllByTestId('ladder')).toHaveLength(3));
    const eur = screen.getAllByTestId('ladder').find(l => l.getAttribute('data-curve-name') === 'EUR ESTR (books)' && l.getAttribute('data-currency') === 'EUR')!;
    // Maturity order, not the quote order (10Y, 1Y, 6M, 2Y).
    expect(within(eur).getByTestId('ladder-chart')).toHaveAttribute('data-pillars', '6M|1Y|2Y|10Y');
    const rows = within(eur).getAllByTestId('ladder-row').map(r => r.textContent);
    expect(rows[0]).toContain('6M');
    expect(rows[3]).toContain('10Y');
    // Parallel sum = the summary's per-curve total: EUR trades t0, t2, t4.
    const card = eur.closest('section')!;
    expect(within(card).getByTestId('ladder-parallel-value')).toHaveTextContent('-4,584.00 EUR');

    act(() => writeShowTechnicalDetails(true));
    await user.click(await screen.findByTestId('sensitivity-tab-diagnostics'));
    expect(screen.getByTestId('sensitivity-scenario-split').parentElement).toHaveTextContent('4 patched · 2 rebuilt · 1 refused');
    expect(screen.getByTestId('sensitivity-time-split').parentElement).toHaveTextContent('ours 210 ms · engine 3.40 s · decode 1.20 s · prep 500 ms');
    expect(screen.getByTestId('run-blocks-from-store')).toHaveTextContent('38');
  });

  it('a parallel run charts one bar per curve', async () => {
    const id = await startSensitivity('parallel');
    renderAt(`/portfolio/runs/${id}`);
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'done'), { timeout: 8000 });
    const chart = await screen.findByTestId('ladders-parallel-chart');
    expect(chart).toHaveAttribute('data-bars', '3');
  });

  it('breakdown by sub-book, trades sorted by size with the drawer, refusals by code', async () => {
    const user = userEvent.setup();
    api.current.sens.unsupported = { commodity_swaps: 2 };
    const id = await startSensitivity();
    renderAt(`/portfolio/runs/${id}`);
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'done'), { timeout: 8000 });

    await user.click(screen.getByTestId('sensitivity-tab-breakdown'));
    await user.click(await screen.findByTestId('breakdown-sub_book'));
    const table = await screen.findByTestId('breakdown-table-sub_book');
    await waitFor(() => expect(within(table).getAllByTestId('breakdown-row')).toHaveLength(2));
    expect(within(table).getAllByTestId('breakdown-row')[0]).toHaveTextContent('Example · EUR swaps');
    expect(screen.getByTestId('where')).toHaveTextContent('by=sub_book');

    await user.click(screen.getByTestId('sensitivity-tab-trades'));
    await waitFor(() => expect(screen.getAllByTestId('sensitivity-trade').length).toBeGreaterThan(0));
    const names = screen.getAllByTestId('sensitivity-trade').map(n => n.textContent);
    expect(names[0]).toBe('IRS EUR 0004');
    const listCall = api.current.calls.filter(c => c.path.includes('group_by=trade')).pop()!;
    expect(listCall.path).toContain('sort=-abs_delta');
    await user.click(screen.getAllByTestId('entity-list-row')[0]);
    const drawer = await screen.findByTestId('sensitivity-trade-drawer');
    // The trade's own ladder per pillar (trade_id filter), in maturity order.
    await waitFor(() => expect(within(drawer).getAllByTestId('sensitivity-drawer-ladder')).toHaveLength(1));
    expect(within(drawer).getByTestId('sensitivity-drawer-ladder')).toHaveAttribute('data-curve-name', 'EUR ESTR (books)');
    expect(within(drawer).getByTestId('ladder-chart')).toHaveAttribute('data-pillars', '6M|1Y|2Y|10Y');
    expect(within(drawer).getAllByTestId('sensitivity-drawer-pillar').map(r => r.textContent)).toEqual([
      expect.stringContaining('+2.00'),
      expect.stringContaining('-50.00'),
      expect.stringContaining('-500.00'),
      expect.stringContaining('-2,000.00'),
    ]);
    const drawerCall = api.current.calls.filter(c => c.path.includes('trade_id=')).pop()!;
    expect(drawerCall.path).toContain('group_by=pillar');
    expect(drawerCall.path).toContain('trade_id=t4');
    expect(within(drawer).getByTestId('sensitivity-drawer-total')).toHaveTextContent('-2,548.00 EUR');
    await user.keyboard('{Escape}');

    await user.click(screen.getByTestId('sensitivity-tab-refusals'));
    const ref = await screen.findByTestId('scenario-refusals');
    expect(within(ref).getByTestId('scenario-refusal-row')).toHaveAttribute('data-code', 'quote_not_bumpable');
    expect(within(ref).getByTestId('scenario-refusal-row')).toHaveTextContent('USD SOFR (books) 3M');
    expect(within(ref).getByTestId('scenario-refusal-row')).not.toHaveTextContent('quote_not_bumpable');
    expect(screen.getByTestId('sensitivity-tab-refusals')).toHaveTextContent('Not included');
    expect(screen.getByTestId('unsupported-row')).toHaveAttribute('data-kind', 'commodity_swaps');
    expect(screen.getByTestId('unsupported-row')).toHaveTextContent('2');
    expect(screen.getByTestId('sensitivity-tab-refusals')).toHaveTextContent('(3)');
  });

  it('exports the CSV and cancels a running run', async () => {
    const user = userEvent.setup();
    api.current.runState.step = 1;
    const id = await startSensitivity();
    renderAt(`/portfolio/runs/${id}`);
    const cancel = await screen.findByTestId('run-cancel');
    await waitFor(() => expect(screen.getByTestId('sensitivity-export')).not.toBeDisabled(), { timeout: 4000 });
    await user.click(screen.getByTestId('sensitivity-export'));
    await waitFor(() => expect(api.current.calls.some(c => c.method === 'DOWNLOAD' && c.path === `/v1/runs/${id}/sensitivities/export.csv`)).toBe(true));
    await user.click(cancel);
    await waitFor(() => expect(posts(`/v1/runs/${id}:cancel`)).toHaveLength(1));
  });
});

describe('Trade blocks (technical details)', () => {
  it('without the setting: no blocks on the book row menu, the book editor or a run page', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    const desk = (await screen.findAllByTestId('book-row')).find(r => r.getAttribute('data-book-name') === 'Example · Rates desk')!;
    await user.click(within(desk).getByRole('button', { name: 'Actions for Example · Rates desk' }));
    expect(screen.queryByTestId('book-row-blocks')).toBeNull();
    expect(screen.queryByText(/block/i)).toBeNull();
    cleanup();
    renderAt('/portfolio/books/desk');
    await waitFor(() => expect(api.current.calls.some(c => c.path.startsWith('/v1/books'))).toBe(true));
    await new Promise(r => setTimeout(r, 200));
    expect(screen.queryByTestId('book-diagnostics')).toBeNull();
    expect(api.current.calls.some(c => c.path.includes('trade-blocks'))).toBe(false);
  });

  it('the book Diagnostics section shows the status and Build blocks queues a maintenance run that links', async () => {
    const user = userEvent.setup();
    writeShowTechnicalDetails(true);
    renderAt('/portfolio/books/desk');
    await user.click(await screen.findByTestId('book-diagnostics-toggle'));
    const dialog = await screen.findByTestId('book-blocks');
    await waitFor(() => expect(within(dialog).getByTestId('blocks-state')).toHaveAttribute('data-state', 'missing'));
    expect(within(dialog).getByText('Prepared trade data that makes runs and sensitivities faster.')).toBeInTheDocument();
    expect(within(dialog).getByTestId('blocks-sentence')).toHaveTextContent('3 of 6 trades have a current block (4.2 kB), 1 stale, 2 missing');
    expect(within(dialog).getByTestId('blocks-bytes')).toHaveTextContent('4.2 kB');
    await user.click(within(dialog).getByTestId('blocks-build'));
    const link = await within(dialog).findByTestId('blocks-build-run');
    expect(posts('/v1/books/desk/trade-blocks:build')).toHaveLength(1);
    await user.click(link);
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/\/portfolio\/runs\/blk-\d+/));
    expect(await screen.findByTestId('run-title')).toHaveTextContent('Maintenance of Example · Rates desk');
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'done'), { timeout: 6000 });
    expect(screen.getByTestId('run-block-build-note')).toBeInTheDocument();
    expect(screen.getByTestId('run-blocks-built')).toHaveTextContent('6');
    expect(screen.queryByTestId('run-export')).not.toBeInTheDocument();
  });

  it('shows trades that cannot be built apart from the missing ones, with the reason per product', async () => {
    api.current.sens.blocks.desk = {
      book_id: 'desk', mode: 'store', trades: 6, current: 4, stale: 0, missing: 0, cannot_build: 2, bytes: 4_200, schema_key: 'k', last_built_at: T,
      last_build_run_id: 'blk-7', last_build_snapshot_id: 'snap-new',
      by_product: [
        { product_kind: 'swaps_ir', trades: 4, current: 4, stale: 0, missing: 0, cannot_build: 0, reasons: [], bytes: 4_200 },
        { product_kind: 'commodity_swaps', trades: 2, current: 0, stale: 0, missing: 0, cannot_build: 2, reasons: [{ code: 'pricing_as_of_mismatch', count: 2, message: 'Curve dated 2026-11-13; the request has as_of = 2026-11-19.' }], bytes: 0 },
      ],
    };
    writeShowTechnicalDetails(true);
    const user = userEvent.setup();
    renderAt('/portfolio/books/desk');
    await user.click(await screen.findByTestId('book-diagnostics-toggle'));
    const card = await screen.findByTestId('book-blocks');
    await waitFor(() => expect(within(card).getByTestId('blocks-state')).toHaveAttribute('data-state', 'current'));
    expect(within(card).getByTestId('blocks-missing')).toHaveTextContent('0');
    expect(within(card).getByTestId('blocks-cannot-build-count')).toHaveTextContent('2');
    expect(within(card).getByTestId('blocks-cannot-build-chip')).toHaveTextContent('2 cannot build');
    const product = within(card).getByTestId('blocks-cannot-build-product');
    expect(product).toHaveAttribute('data-product', 'commodity_swaps');
    expect(within(product).getByTestId('blocks-cannot-build-reason')).toHaveTextContent('pricing_as_of_mismatch (2)');
    expect(within(product).getByTestId('blocks-cannot-build-reason')).toHaveTextContent('as_of = 2026-11-19');
    expect(within(card).getByTestId('blocks-last-build-run')).toHaveAttribute('href', '/portfolio/runs/blk-7');
  });

  it('a block build run lists the trades it could not build per product', async () => {
    await api.current.verbs.orchestratorPost('/v1/books/desk/trade-blocks:build', {});
    const run = api.current.runState.runs[0];
    run.status = 'done';
    writeShowTechnicalDetails(true);
    run.timing = { ...run.timing, finished_at: T, blocks: { mode: 'store', from_store: 0, built: 4, written: 4, trades_loaded: 6, read_s: 0.1, assembly_s: 0, build_failed: 2, fallback_trades: 1, failures: { commodity_swaps: { pricing_as_of_mismatch: { count: 2, message: 'Curve dated 2026-11-13.', trades: ['a', 'b'] } } } } } as never;
    renderAt(`/portfolio/runs/${run.id}`);
    expect(await screen.findByTestId('run-blocks-build-failed')).toHaveTextContent('2');
    expect(screen.getByTestId('run-blocks-fallback')).toHaveTextContent('1');
    expect(screen.getByTestId('run-blocks-failure')).toHaveTextContent('pricing_as_of_mismatch');
    expect(screen.getByTestId('run-blocks-failure')).toHaveTextContent('Curve dated 2026-11-13.');
  });

  it('the book Diagnostics section is collapsed and reads the status only when opened', async () => {
    writeShowTechnicalDetails(true);
    const user = userEvent.setup();
    renderAt('/portfolio/books/desk');
    await screen.findByTestId('book-diagnostics-toggle');
    expect(api.current.calls.some(c => c.path.includes('trade-blocks'))).toBe(false);
    await user.click(screen.getByTestId('book-diagnostics-toggle'));
    const card = await screen.findByTestId('book-blocks');
    await waitFor(() => expect(within(card).getByTestId('blocks-current')).toHaveTextContent('3'));
    expect(within(card).getByTestId('blocks-stale')).toHaveTextContent('1');
    expect(within(card).getByTestId('blocks-missing')).toHaveTextContent('2');
  });

  it('a valuation run shows its block figures in Diagnostics, and none when the run has none', async () => {
    writeShowTechnicalDetails(true);
    const user = userEvent.setup();
    const res = await api.current.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: 'snap-new' });
    const run = (res as { data: { id: string } }).data;
    const stored = api.current.runState.runs.find(r => r.id === run.id)!;
    stored.timing = { ...stored.timing, blocks: { mode: 'store', from_store: 1200, built: 3, written: 3, trades_loaded: 3, read_s: 2.1, assembly_s: 0.97 } };
    renderAt(`/portfolio/runs/${run.id}`);
    await user.click(await screen.findByTestId('run-tab-diagnostics'));
    expect(await screen.findByTestId('run-blocks-from-store')).toHaveTextContent('1,200');
    expect(screen.getByTestId('run-blocks-read')).toHaveTextContent('2.10 s');
    expect(screen.getByTestId('run-blocks-assembly')).toHaveTextContent('970 ms');
    cleanup();
    const res2 = await api.current.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: 'snap-new' });
    renderAt(`/portfolio/runs/${(res2 as { data: { id: string } }).data.id}`);
    await user.click(await screen.findByTestId('run-tab-diagnostics'));
    await screen.findByTestId('run-diagnostics');
    expect(screen.queryByTestId('run-blocks')).not.toBeInTheDocument();
  });
});

describe('Runs list', () => {
  it('lists the desk kinds with their label, hides maintenance runs, and filters by kind', async () => {
    const user = userEvent.setup();
    await api.current.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: 'snap-new' });
    await startSensitivity();
    await api.current.verbs.orchestratorPost('/v1/books/desk/trade-blocks:build', {});
    renderAt('/portfolio/runs');
    await waitFor(() => expect(screen.getAllByTestId('run-kind')).toHaveLength(2));
    expect(screen.getAllByTestId('run-kind').map(k => k.textContent)).toEqual(['Sensitivities', 'Valuation']);
    expect(screen.queryByTestId('filter-run-maintenance')).toBeNull();
    expect(Array.from((screen.getByTestId('filter-run-kind') as HTMLSelectElement).options).map(o => o.value)).not.toContain('block_build');
    // With the setting on, a filter lists the maintenance runs too.
    act(() => writeShowTechnicalDetails(true));
    await user.click(await screen.findByTestId('filter-run-maintenance'));
    await waitFor(() => expect(screen.getAllByTestId('run-kind')).toHaveLength(3));
    expect(screen.getAllByTestId('run-kind').map(k => k.textContent)).toEqual(['Maintenance', 'Sensitivities', 'Valuation']);
    expect(api.current.calls.find(c => c.path.startsWith('/v1/runs?'))!.path).toContain('kind=all');
    await user.selectOptions(screen.getByTestId('filter-run-kind'), 'sensitivity');
    await waitFor(() => expect(screen.getAllByTestId('run-kind')).toHaveLength(1));
    expect(screen.getByTestId('run-kind')).toHaveAttribute('data-kind', 'sensitivity');
  });
});
