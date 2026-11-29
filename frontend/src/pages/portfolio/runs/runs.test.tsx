// Portfolio → Runs on an in-memory API: "Value book" queues a run on the
// latest frozen snapshot, the list and the run page follow it to done by
// polling, the results table filters / sorts on the server, the summary
// and refused tabs read the totals, Cancel / Rerun failed / Export CSV.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { createFakeRunsApi, makeTrades, type FakeRunsApi } from '../../../test/fakeRunsApi';
import { __resetSnapshotCacheForTests } from '../../../components/products/MarketSnapshotSelect';
import { __resetBookFilterCacheForTests } from '../../../components/entity/PagedEntityList';

const api = vi.hoisted(() => ({ current: null as unknown as FakeRunsApi }));
vi.mock('../../../lib/api/orchestrator', async orig => ({
  ...(await orig<typeof import('../../../lib/api/orchestrator')>()),
  orchestratorGet: (p: string) => api.current.verbs.orchestratorGet(p),
  orchestratorPost: (p: string, b: unknown) => api.current.verbs.orchestratorPost(p, b),
  orchestratorPatch: (p: string, b: unknown) => api.current.verbs.orchestratorPatch(p, b),
  orchestratorDelete: (p: string) => api.current.verbs.orchestratorDelete(p),
  orchestratorDownload: (p: string, f: string) => api.current.verbs.orchestratorDownload(p, f),
}));
vi.mock('../../../components/Header', () => ({ default: () => null }));
vi.mock('react-plotly.js', () => ({ default: () => <div data-testid="plot" /> }));

import BooksPage from '../BooksPage';
import RunDetail from './RunDetail';
import RunsPage from './RunsPage';
import { act } from '@testing-library/react';
import { TECHNICAL_DETAILS_KEY, writeShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

const T = '2026-11-20T00:00:00Z';

function seed(trades = makeTrades(40, 4, 2)) {
  const a = api.current;
  a.state.books.push(
    { id: 'desk', name: 'Example · Rates desk', currency: 'EUR', parent_book_id: null, created_at: T, updated_at: T },
    { id: 'eur', name: 'Example · EUR swaps', currency: 'EUR', parent_book_id: 'desk', created_at: T, updated_at: T },
    { id: 'bonds', name: 'Example · Bonds', currency: 'EUR', parent_book_id: 'desk', created_at: T, updated_at: T },
  );
  for (const t of trades) a.state.positions.push({ id: `pos-${t.trade_id}`, book_id: t.book_id, product_kind: t.product_kind as never, trade_id: t.trade_id, quantity: 1, created_at: T, updated_at: T });
  a.state.snapshots.push(
    { id: 'snap-old', name: 'EOD 2026-11-18', as_of: '2026-11-18', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T } as never,
    { id: 'snap-new', name: 'EOD 2026-11-19', as_of: '2026-11-19', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T } as never,
  );
  a.runState.trades = trades;
  a.runState.history['hist-t0'] = { id: 'hist-t0', product: 'swap_ir', run_id: 'run-1', npv: -2500 };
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
  api.current = createFakeRunsApi();
  seed();
  window.localStorage.removeItem(TECHNICAL_DETAILS_KEY);
});
const last = <T,>(xs: T[]): T => xs[xs.length - 1];

afterEach(cleanup);

const runCalls = (pred: (p: string) => boolean) => api.current.calls.filter(c => pred(c.path));

describe('Value book', () => {
  it('queues a run on the latest frozen snapshot with the options folded away, then opens it', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    const desk = (await screen.findAllByTestId('book-row')).find(r => r.getAttribute('data-book-name') === 'Example · Rates desk')!;
    await user.click(within(desk).getByRole('button', { name: 'Actions for Example · Rates desk' }));
    await user.click(screen.getByTestId('book-row-value'));
    const dialog = await screen.findByTestId('value-book-dialog');
    expect(within(dialog).getByTestId('value-book-positions')).toHaveTextContent('40 positions with the sub-books');
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot')).toHaveValue('snap-new'));
    expect(within(dialog).getByTestId('value-book-options')).not.toHaveAttribute('open');
    await user.click(within(dialog).getByTestId('value-book-submit'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/portfolio/runs/run-1'));
    const post = runCalls(p => p === '/v1/runs').find(c => c.method === 'POST')!;
    // Defaults are the server's: nothing but the book and the snapshot.
    expect(post.body).toEqual({ book_id: 'desk', market_snapshot_id: 'snap-new' });
  });

  it('sends the options that were changed and refuses an invalid batch size', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    const desk = (await screen.findAllByTestId('book-row')).find(r => r.getAttribute('data-book-name') === 'Example · Rates desk')!;
    await user.click(within(desk).getByRole('button', { name: 'Actions for Example · Rates desk' }));
    await user.click(screen.getByTestId('book-row-value'));
    const dialog = await screen.findByTestId('value-book-dialog');
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot')).toHaveValue('snap-new'));
    await user.selectOptions(within(dialog).getByTestId('value-book-snapshot'), 'snap-old');
    await user.click(within(dialog).getByText('Options'));
    // Batch size and concurrency are technical: only with "Show technical details".
    expect(within(dialog).queryByTestId('value-book-batch')).toBeNull();
    act(() => writeShowTechnicalDetails(true));
    await user.click(within(dialog).getByText('Diagnostics'));
    const batch = within(dialog).getByTestId('value-book-batch');
    await user.clear(batch);
    await user.type(batch, '0');
    expect(within(dialog).getByTestId('value-book-field-error')).toHaveTextContent('Batch size');
    expect(within(dialog).getByTestId('value-book-submit')).toBeDisabled();
    await user.clear(batch);
    await user.type(batch, '500');
    await user.type(within(dialog).getByTestId('value-book-concurrency'), '4');
    await user.click(within(dialog).getByTestId('value-book-flows'));
    await user.click(within(dialog).getByTestId('value-book-product-cds'));
    await user.click(within(dialog).getByTestId('value-book-submit'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/portfolio/runs/run-1'));
    const post = runCalls(p => p === '/v1/runs').find(c => c.method === 'POST')!;
    const body = post.body as { market_snapshot_id: string; config: { products: string[] } & Record<string, unknown> };
    expect(body.market_snapshot_id).toBe('snap-old');
    expect(body.config).toMatchObject({ batch_size: 500, max_concurrency: 4, include_flows: true });
    expect(body.config.products).not.toContain('cds');
    expect(body.config.products).toHaveLength(8);
  });
});

describe('Runs list', () => {
  it('shows each run with its snapshot, live progress and counts, and filters by status', async () => {
    const user = userEvent.setup();
    const a = api.current;
    a.runState.step = 10;
    await a.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: 'snap-new' });
    renderAt('/portfolio/runs');
    const row = await screen.findByTestId('entity-list-row');
    expect(row).toHaveTextContent('Example · Rates desk');
    expect(row).toHaveTextContent('EOD 2026-11-19');
    expect(row).toHaveTextContent('as of 2026-11-19');
    // Polled every second until done: running with a progress bar, then done.
    await waitFor(() => expect(within(row).getByTestId('run-progress')).toBeInTheDocument(), { timeout: 3000 });
    await waitFor(() => expect(within(row).getByTestId('run-status')).toHaveAttribute('data-status', 'done'), { timeout: 8000 });
    expect(within(row).getByTestId('run-counts')).toHaveTextContent('34 of 40');
    expect(within(row).getByTestId('run-counts')).toHaveTextContent('6 not valued');
    expect(row).not.toHaveTextContent(/Trades\/s|Wall time/);
    expect(within(row).queryByTestId('run-progress')).toBeNull();

    await user.selectOptions(screen.getByTestId('filter-run-status'), 'failed');
    await waitFor(() => expect(screen.queryByTestId('entity-list-row')).toBeNull());
    expect(last(runCalls(p => p.startsWith('/v1/runs?'))).path).toContain('status=failed');
    expect(screen.getByTestId('where')).toHaveTextContent('status=failed');
  }, 15_000);
});

describe('Run detail', () => {
  async function finishedRun() {
    const a = api.current;
    a.runState.step = 1000;
    await a.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: 'snap-new' });
    await a.verbs.orchestratorGet('/v1/runs/run-1'); // running
    await a.verbs.orchestratorGet('/v1/runs/run-1'); // done
  }

  it('shows the KPIs and the results, filtered and sorted by the API', async () => {
    const user = userEvent.setup();
    await finishedRun();
    renderAt('/portfolio/runs/run-1');
    expect(await screen.findByTestId('run-title')).toHaveTextContent('Valuation of Example · Rates desk');
    expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'done');
    expect(screen.getByTestId('run-kpi-counts')).toHaveTextContent('34 of 40');
    expect(screen.getByTestId('run-kpi-not-valued')).toHaveTextContent('6 not valued: 4 missing or invalid input · 2 took too long');
    await waitFor(() => expect(screen.getByTestId('run-npv-total')).toHaveTextContent('EUR'));
    expect(screen.getByTestId('run-npv-by-ccy')).toHaveTextContent('USD');
    // Execution figures are not on the main view, and no Diagnostics tab without the setting.
    expect(screen.getByTestId('run-kpis')).not.toHaveTextContent(/Engine requests|In flight|Trades \/ s|Wall time|block/i);
    expect(screen.queryByTestId('run-kpi-requests')).toBeNull();
    expect(screen.queryByTestId('run-tab-diagnostics')).toBeNull();
    act(() => writeShowTechnicalDetails(true));
    await user.click(await screen.findByTestId('run-tab-diagnostics'));
    expect(screen.getByTestId('run-kpi-concurrency')).toHaveTextContent('started 8, settled 9');
    expect(screen.getByTestId('run-kpi-concurrency').parentElement).toHaveTextContent('range 2 to 10 · 2 adjustments');
    expect(screen.getByTestId('run-kpi-requests')).toHaveTextContent('1');
    expect(screen.getByTestId('run-kpi-tps').parentElement).toHaveTextContent('2 runners');
    expect(screen.getByTestId('run-path-batch')).toHaveTextContent('Batched: Fixed-rate bond, IR swap');
    expect(screen.queryByTestId('run-path-per-trade')).toBeNull();
    expect(screen.getByTestId('run-by-product')).toHaveTextContent('batched');
    await user.click(screen.getByTestId('run-tab-results'));
    expect(await screen.findAllByTestId('entity-list-row')).toHaveLength(40);
    expect(screen.getByTestId('entity-list-count')).toHaveTextContent('40 results');

    await user.selectOptions(screen.getByTestId('filter-result-status'), 'refused');
    await waitFor(() => expect(screen.getAllByTestId('entity-list-row')).toHaveLength(4));
    expect(last(runCalls(p => p.includes('/results?'))).path).toContain('status=refused');
    await user.selectOptions(screen.getByTestId('filter-result-status'), 'timed_out');
    await waitFor(() => expect(screen.getAllByTestId('entity-list-row')).toHaveLength(2));
    expect(screen.getAllByTestId('result-status')[0]).toHaveTextContent('Timed out');
    expect(screen.getAllByTestId('result-status')[0]).toHaveAttribute('data-status', 'timed_out');

    await user.selectOptions(screen.getByTestId('filter-result-status'), '');
    await user.selectOptions(screen.getByTestId('filter-result-product'), 'bonds_fixed');
    await waitFor(() => expect(screen.getAllByTestId('entity-list-row')).toHaveLength(20));
    await user.click(screen.getByTestId('sort-npv'));
    await waitFor(() => expect(last(runCalls(p => p.includes('/results?'))).path).toContain('sort=npv'));
    // A row opens its trade.
    const first = screen.getAllByTestId('entity-list-row')[0];
    expect(within(first).getByRole('link')).toHaveAttribute('href', expect.stringMatching(/^\/products\/fixed-rate-bond\/t\d+$/));
  });

  it('shows one result with its history row', async () => {
    const user = userEvent.setup();
    await finishedRun();
    renderAt('/portfolio/runs/run-1');
    const first = (await screen.findAllByTestId('entity-list-row'))[0];
    await user.click(within(first).getByRole('button', { name: /Actions for/ }));
    await user.click(screen.getByTestId('result-row-show'));
    const drawer = await screen.findByTestId('result-drawer');
    expect(within(drawer).getByTestId('result-drawer-npv')).toHaveTextContent('-2,500.00 USD');
    expect(within(drawer).getByTestId('result-drawer-measures')).toHaveTextContent('fair_rate');
    // The pricing-history row is technical.
    expect(within(drawer).queryByTestId('result-drawer-history-load')).toBeNull();
    act(() => writeShowTechnicalDetails(true));
    await user.click(within(drawer).getByTestId('result-drawer-history-load'));
    expect(await within(drawer).findByTestId('result-drawer-history')).toHaveTextContent('"run_id": "run-1"');
  });

  it('summary tab and refused tab; Show trades filters the results by code; Rerun failed opens the new run', async () => {
    const user = userEvent.setup();
    await finishedRun();
    renderAt('/portfolio/runs/run-1');
    await screen.findByTestId('run-title');
    await user.click(screen.getByTestId('run-tab-summary'));
    expect(await screen.findByTestId('summary-table-product')).toHaveTextContent('IR swap');
    expect(screen.getByTestId('summary-table-book')).toHaveTextContent('Example · Bonds');
    expect(screen.getByTestId('summary-table-currency')).toHaveTextContent('USD');
    expect(screen.getByTestId('summary-chart-product')).toHaveAttribute('data-bars', '2');

    await user.click(screen.getByTestId('run-tab-errors'));
    expect(screen.getByTestId('run-tab-errors')).toHaveTextContent('Not valued (6)');
    const rows = await screen.findAllByTestId('error-row');
    expect(rows.map(r => r.getAttribute('data-code'))).toEqual(['engine_timeout', 'missing_required_fixing']);
    expect(rows[0]).toHaveTextContent('Timed out');
    expect(rows[0]).toHaveTextContent('took too long');
    expect(rows[1]).toHaveTextContent('fixing');
    // Codes only with "Show technical details".
    expect(screen.queryByTestId('error-code')).toBeNull();
    expect(rows[1]).not.toHaveTextContent('missing_required_fixing');
    expect(screen.getByTestId('errors-rerun')).toHaveTextContent('Rerun 6 not valued');
    const err = rows[1];
    expect(err).toHaveTextContent('4');
    await user.click(within(err).getByTestId('error-show'));
    await waitFor(() => expect(screen.getAllByTestId('entity-list-row')).toHaveLength(4));
    expect(screen.getByTestId('where')).toHaveTextContent('rstatus=refused');
    expect(screen.getByTestId('where')).toHaveTextContent('q=missing_required_fixing');

    await user.click(screen.getByTestId('run-rerun'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/portfolio/runs/run-2'));
    expect(await screen.findByTestId('run-source')).toHaveTextContent('rerun of the trades not valued earlier');
  });

  it('follows a running run to done, cancels another, and exports the CSV', async () => {
    const user = userEvent.setup();
    const a = api.current;
    a.runState.step = 15;
    await a.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: 'snap-new' });
    renderAt('/portfolio/runs/run-1');
    await screen.findByTestId('run-title');
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'running'), { timeout: 3000 });
    expect(screen.getByTestId('run-cancel')).toBeEnabled();
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'done'), { timeout: 8000 });
    expect(screen.getByTestId('run-progress')).toHaveAttribute('data-done', '40');
    expect(screen.queryByTestId('run-cancel')).toBeNull();
    await user.click(screen.getByTestId('run-export'));
    expect(a.calls.find(c => c.method === 'DOWNLOAD')!.path).toBe('/v1/runs/run-1/export.csv');
    cleanup();

    // Cancel a second run while it runs.
    a.runState.step = 5;
    await a.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: 'snap-new' });
    renderAt('/portfolio/runs/run-2');
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'running'), { timeout: 3000 });
    await user.click(screen.getByTestId('run-cancel'));
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveAttribute('data-status', 'cancelled'), { timeout: 4000 });
    expect(runCalls(p => p === '/v1/runs/run-2:cancel')).toHaveLength(1);
    // No more polling once it ended.
    const polls = runCalls(p => p === '/v1/runs/run-2').length;
    await new Promise(r => setTimeout(r, 1500));
    expect(runCalls(p => p === '/v1/runs/run-2').length).toBe(polls);
  }, 20_000);

  it('a run that does not exist shows the not-found state', async () => {
    renderAt('/portfolio/runs/nope');
    expect(await screen.findByTestId('not-found')).toHaveTextContent('This run does not exist');
  });
});
