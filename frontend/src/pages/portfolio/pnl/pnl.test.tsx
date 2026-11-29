// Portfolio → P&L on an in-memory API: the New P&L report dialog (two
// snapshots with their coverage, two runs, the factor split), the report
// page following a report to done (KPIs, waterfall, legs that add up,
// factors, breakdowns, top movers, lines with filters and links, residual &
// excluded, passes), FX gaps, Export CSV / Delete, the list with live rows,
// "P&L vs previous run" on a run page, and the Value book coverage guard.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { createFakePnlApi, type FakePnlApi } from '../../../test/fakePnlApi';
import { makeTrades } from '../../../test/fakeRunsApi';
import { __resetSnapshotCacheForTests } from '../../../components/products/MarketSnapshotSelect';
import { __resetBookFilterCacheForTests } from '../../../components/entity/PagedEntityList';

const api = vi.hoisted(() => ({ current: null as unknown as FakePnlApi }));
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
vi.mock('../../../lib/asOfDate', async orig => ({ ...(await orig<typeof import('../../../lib/asOfDate')>()), getAsOfDate: () => '2026-11-21' }));

import BooksPage from '../BooksPage';
import RunDetail from '../runs/RunDetail';
import PnlReportDetail from './PnlReportDetail';
import PnlReportsPage from './PnlReportsPage';

const T = '2026-11-20T00:00:00Z';

function seed() {
  const a = api.current;
  a.state.books.push(
    { id: 'desk', name: 'Example · Rates desk', currency: 'EUR', parent_book_id: null, created_at: T, updated_at: T },
    { id: 'eur', name: 'Example · EUR swaps', currency: 'EUR', parent_book_id: 'desk', created_at: T, updated_at: T },
    { id: 'bonds', name: 'Example · Bonds', currency: 'EUR', parent_book_id: 'desk', created_at: T, updated_at: T },
  );
  const trades = makeTrades(30);
  for (const t of trades) a.state.positions.push({ id: `pos-${t.trade_id}`, book_id: t.book_id, product_kind: t.product_kind as never, trade_id: t.trade_id, quantity: 1, created_at: T, updated_at: T });
  a.state.snapshots.push(
    { id: 'snap-17', name: 'EOD 2026-11-17', as_of: '2026-11-17', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T } as never,
    { id: 'snap-18', name: 'EOD 2026-11-18', as_of: '2026-11-18', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T } as never,
    { id: 'snap-19', name: 'EOD 2026-11-19', as_of: '2026-11-19', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T } as never,
  );
  a.runState.trades = trades;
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
        <Route path="/portfolio/runs/:id" element={<RunDetail />} />
        <Route path="/portfolio/pnl" element={<PnlReportsPage />} />
        <Route path="/portfolio/pnl/:id" element={<PnlReportDetail />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );

beforeEach(() => {
  __resetSnapshotCacheForTests();
  __resetBookFilterCacheForTests();
  api.current = createFakePnlApi();
  seed();
});
afterEach(cleanup);

const calls = (pred: (c: { method: string; path: string }) => boolean) => api.current.calls.filter(pred);
const where = () => screen.getByTestId('where').textContent ?? '';

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  renderAt('/portfolio/pnl');
  await user.click(await screen.findByTestId('pnl-new'));
  const dialog = await screen.findByTestId('pnl-new-dialog');
  await waitFor(() => expect(within(dialog).getByTestId('pnl-new-book')).toHaveValue('desk'));
  return dialog;
}

/** Create a report on two snapshots and wait for its page to be done. */
async function reportDone(user: ReturnType<typeof userEvent.setup>, opts: { byFactor?: boolean } = {}) {
  const dialog = await openDialog(user);
  await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-b')).toHaveValue('snap-19'));
  if (opts.byFactor) await user.click(within(dialog).getByTestId('pnl-new-by-factor'));
  await user.click(within(dialog).getByTestId('pnl-new-submit'));
  await waitFor(() => expect(where()).toMatch(/^\/portfolio\/pnl\/pnl-1/));
  await screen.findByTestId('pnl-kpis', {}, { timeout: 5000 });
}

describe('New P&L report', () => {
  it('defaults to the two latest snapshots covering the book and queues the report on them', async () => {
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-b')).toHaveValue('snap-19'));
    expect(within(dialog).getByTestId('pnl-new-snap-a')).toHaveValue('snap-18');
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-a-coverage')).toHaveTextContent('Covers all 30 positions.'));
    expect(within(dialog).getByTestId('pnl-new-factor')).toHaveTextContent('at most 20 changes');
    await user.click(within(dialog).getByTestId('pnl-new-by-factor'));
    await user.click(within(dialog).getByTestId('pnl-new-submit'));
    await waitFor(() => expect(where()).toBe('/portfolio/pnl/pnl-1'));
    const post = calls(c => c.method === 'POST' && c.path === '/v1/pnl-reports')[0] as { body?: unknown };
    expect(post.body).toEqual({ book_id: 'desk', snapshot_a_id: 'snap-18', snapshot_b_id: 'snap-19', explain_by_factor: true });
  });

  it('refuses A after B, and the same snapshot twice', async () => {
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-b')).toHaveValue('snap-19'));
    await user.selectOptions(within(dialog).getByTestId('pnl-new-snap-a'), 'snap-19');
    expect(within(dialog).getByTestId('pnl-new-problem')).toHaveTextContent('same snapshot');
    expect(within(dialog).getByTestId('pnl-new-submit')).toBeDisabled();
    await user.selectOptions(within(dialog).getByTestId('pnl-new-snap-b'), 'snap-17');
    expect(within(dialog).getByTestId('pnl-new-problem')).toHaveTextContent('dated after B');
  });

  it('compares two finished runs', async () => {
    const user = userEvent.setup();
    const a = api.current;
    // Two finished runs of the desk.
    for (const snap of ['snap-18', 'snap-19']) {
      const res = await a.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: snap });
      const id = (res as { data: { id: string } }).data.id;
      for (let i = 0; i < 3; i++) await a.verbs.orchestratorGet(`/v1/runs/${id}`);
    }
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByTestId('pnl-new-source-runs'));
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-run-b')).toHaveValue('run-2'));
    expect(within(dialog).getByTestId('pnl-new-run-a')).toHaveValue('run-1');
    await user.click(within(dialog).getByTestId('pnl-new-submit'));
    await waitFor(() => expect(where()).toBe('/portfolio/pnl/pnl-1'));
    const post = calls(c => c.method === 'POST' && c.path === '/v1/pnl-reports')[0] as { body?: unknown };
    expect(post.body).toEqual({ book_id: 'desk', run_a_id: 'run-1', run_b_id: 'run-2' });
  });

  it('shows what an incomplete snapshot misses, and reports anyway on partial runs', async () => {
    const user = userEvent.setup();
    api.current.state.coverage['snap-19'] = {
      positions: 30,
      covered: 20,
      complete: false,
      missing_items: [{ kind: 'index', id: 'idx-1', name: 'Euribor 6M with fixings', positions: 10 }],
    };
    const dialog = await openDialog(user);
    // The latest covering snapshot is 18; 17 before it.
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-b')).toHaveValue('snap-18'));
    expect(within(dialog).getByTestId('pnl-new-snap-a')).toHaveValue('snap-17');
    await user.selectOptions(within(dialog).getByTestId('pnl-new-snap-a'), 'snap-18');
    await user.selectOptions(within(dialog).getByTestId('pnl-new-snap-b'), 'snap-19');
    await waitFor(() =>
      expect(within(dialog).getByTestId('pnl-new-snap-b-coverage')).toHaveTextContent('Misses 1 market object referenced by 10 positions: Euribor 6M with fixings (index, 10).'),
    );
    expect(within(dialog).getByTestId('pnl-new-submit')).toBeDisabled();
    await user.click(within(dialog).getByTestId('pnl-new-allow-partial'));
    expect(within(dialog).getByTestId('pnl-new-submit')).toHaveTextContent('Report anyway (partial)');
    await user.click(within(dialog).getByTestId('pnl-new-submit'));
    await waitFor(() => expect(where()).toBe('/portfolio/pnl/pnl-1'));
    const runPosts = calls(c => c.method === 'POST' && c.path === '/v1/runs') as Array<{ body?: { market_snapshot_id: string; config?: { allow_partial?: boolean } } }>;
    expect(runPosts.map(p => [p.body?.market_snapshot_id, p.body?.config?.allow_partial])).toEqual([
      ['snap-18', true],
      ['snap-19', true],
    ]);
    const post = calls(c => c.method === 'POST' && c.path === '/v1/pnl-reports')[0] as { body?: unknown };
    expect(post.body).toEqual({ book_id: 'desk', snapshot_a_id: 'snap-18', snapshot_b_id: 'snap-19', allow_partial: true });
  });

  it('shows the API refusal of an incomplete snapshot with its missing objects, then reports anyway', async () => {
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-b')).toHaveValue('snap-19'));
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-b-coverage')).toHaveAttribute('data-complete', 'true'));
    // The snapshot lost an object after the dialog checked it: the API refuses.
    api.current.state.coverage['snap-19'] = { positions: 30, covered: 20, complete: false, missing_items: [{ kind: 'index', id: 'idx-1', name: 'Euribor 6M with fixings', positions: 10 }] };
    await user.click(within(dialog).getByTestId('pnl-new-submit'));
    const panel = await within(dialog).findByTestId('pnl-new-incomplete');
    expect(within(panel).getByTestId('pnl-new-incomplete-summary')).toHaveTextContent('misses 1 market object the book\'s trades read: 10 of 30 positions would be refused.');
    expect(within(panel).getByTestId('pnl-new-incomplete-item')).toHaveTextContent('Euribor 6M with fixings');
    expect(within(panel).getByTestId('pnl-new-incomplete-item')).toHaveTextContent('used by 10 positions');
    expect(within(panel).getByTestId('pnl-new-incomplete-hint')).toHaveTextContent('Build a snapshot dated 2026-11-19');
    expect(calls(c => c.method === 'POST' && c.path === '/v1/runs')).toHaveLength(0);
    await user.click(within(panel).getByTestId('pnl-new-incomplete-partial'));
    await waitFor(() => expect(where()).toBe('/portfolio/pnl/pnl-1'));
    const posts = calls(c => c.method === 'POST' && c.path === '/v1/pnl-reports') as Array<{ body?: unknown }>;
    expect(posts.map(p => p.body)).toEqual([
      { book_id: 'desk', snapshot_a_id: 'snap-18', snapshot_b_id: 'snap-19' },
      { book_id: 'desk', snapshot_a_id: 'snap-18', snapshot_b_id: 'snap-19', allow_partial: true },
    ]);
  });

  it('builds a snapshot for the book at the workspace date and selects it', async () => {
    const user = userEvent.setup();
    api.current.state.coverage['snap-19'] = { positions: 30, covered: 0, complete: false, missing_items: [{ kind: 'curve', id: 'c', name: 'EUR', positions: 30 }] };
    const dialog = await openDialog(user);
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-b')).toHaveValue('snap-18'));
    await user.selectOptions(within(dialog).getByTestId('pnl-new-snap-b'), 'snap-19');
    await user.click(await within(dialog).findByTestId('pnl-new-snap-b-build'));
    await waitFor(() => expect(calls(c => c.method === 'POST' && c.path === '/v1/market-snapshots')).toHaveLength(1));
    const post = calls(c => c.method === 'POST' && c.path === '/v1/market-snapshots')[0] as { body?: { as_of: string; scope: string } };
    expect(post.body).toMatchObject({ as_of: '2026-11-21', scope: 'all' });
    const built = api.current.state.snapshots.find(s => s.as_of === '2026-11-21')!;
    await waitFor(() => expect(within(dialog).getByTestId('pnl-new-snap-b')).toHaveValue(built.id));
  });
});

describe('Report page', () => {
  it('follows the report to done, then shows KPIs, the waterfall and legs that add up', async () => {
    const user = userEvent.setup();
    await reportDone(user);
    expect(screen.getByTestId('pnl-title')).toHaveTextContent('P&L of Example · Rates desk 2026-11-18 → 2026-11-19');
    expect(screen.getByTestId('pnl-kpi-total')).toHaveTextContent('EUR');
    expect(screen.getByTestId('pnl-kpi-trade-set')).toHaveTextContent('1 / 1 / 1');
    expect(screen.getByTestId('pnl-kpi-refused')).toHaveTextContent('1 / 2');
    const wf = screen.getByTestId('pnl-waterfall');
    expect(wf.getAttribute('data-steps')).toBe('npv_a,carry,market,new,removed,amended,residual,cash_settled,unpriced,npv_b');
    // NPV B − NPV A = carry + market + new + removed + amended + residual − cash + unpriced.
    expect(screen.getByTestId('pnl-legs-total')).toHaveAttribute('data-check', 'adds-up');
    // The legs' P&L (without the cash settled and the unpriced leg) is the KPI's total.
    const kpi = screen.getByTestId('pnl-kpi-total').textContent!.match(/[+−][\d,.]+/)![0];
    expect(screen.getByTestId('pnl-legs-pnl')).toHaveTextContent(kpi);
    // Rows 0, 4, 8, 12, 16 and 20 (common bonds) received 40 each: four in EUR, two in USD at 0.9 = 232 EUR.
    const cashRow = screen.getAllByTestId('pnl-leg-row').find(r => r.getAttribute('data-step') === 'cash_settled')!;
    expect(cashRow).toHaveTextContent('Cash settled');
    expect(cashRow).toHaveTextContent('−232.00');
    expect(screen.getByTestId('pnl-legs-cash')).toHaveTextContent('+232.00');
    expect(screen.getByTestId('pnl-kpi-cash')).toHaveTextContent('+232.00 EUR cash received, in the carry');
    // Polled: queued → runs → roll → done.
    expect(calls(c => c.path === '/v1/pnl-reports/pnl-1').length).toBeGreaterThanOrEqual(3);
  });

  it('splits the market move by object with the factor split', async () => {
    const user = userEvent.setup();
    await reportDone(user, { byFactor: true });
    expect(screen.getByTestId('pnl-waterfall').getAttribute('data-steps')).toBe('npv_a,carry,factor:curve:c-eur,factor:curve:c-usd,cross_term,new,removed,amended,residual,cash_settled,unpriced,npv_b');
    const rows = screen.getAllByTestId('pnl-factor-row');
    expect(rows[0]).toHaveTextContent('Example · EUR ESTR discount');
    expect(screen.getByTestId('pnl-factor-cross')).toHaveTextContent('Cross term');
    expect(screen.getByTestId('pnl-legs-total')).toHaveAttribute('data-check', 'adds-up');
  });

  it('breaks the P&L down by sub-book, product, currency and counterparty', async () => {
    const user = userEvent.setup();
    await reportDone(user);
    expect(screen.getByTestId('pnl-breakdown-chart-by_book')).toBeInTheDocument();
    expect(within(screen.getByTestId('pnl-breakdown-table-by_book')).getAllByTestId('pnl-breakdown-row')).toHaveLength(2);
    await user.click(screen.getByTestId('pnl-dim-by_counterparty'));
    expect(where()).toContain('dim=by_counterparty');
    expect(within(screen.getByTestId('pnl-breakdown-table-by_counterparty')).getByText('Kestrel Markets')).toBeInTheDocument();
  });

  it('lists the lines largest |P&L| first, filters them, and opens a trade in run A', async () => {
    const user = userEvent.setup();
    await reportDone(user);
    await user.click(screen.getByTestId('pnl-tab-lines'));
    await screen.findAllByTestId('pnl-line-trade');
    const lineCalls = calls(c => c.path.startsWith('/v1/pnl-reports/pnl-1/lines'));
    expect(lineCalls[lineCalls.length - 1].path).toContain('sort=-abs_pnl');
    await user.selectOptions(screen.getByTestId('filter-line-status'), 'excluded');
    await waitFor(() => expect(screen.getAllByTestId('pnl-line-status').every(s => s.getAttribute('data-status') === 'excluded')).toBe(true));
    expect(screen.getAllByTestId('pnl-line-status')).toHaveLength(2);
    const row = screen.getAllByTestId('pnl-line-trade')[0].closest('tr')!;
    await user.click(within(row).getByRole('button', { name: /Actions for/ }));
    await user.click(screen.getByTestId('pnl-line-run-a'));
    await waitFor(() => expect(where()).toMatch(/^\/portfolio\/runs\/run-1\?q=t\d+$/));
  });

  it('lists the residual and excluded lines with their reasons and opens all of them', async () => {
    const user = userEvent.setup();
    await reportDone(user);
    await user.click(screen.getByTestId('pnl-tab-refused'));
    const rows = screen.getAllByTestId('pnl-refused-row');
    expect(rows.some(r => /fixing/i.test(r.textContent ?? '') && !(r.textContent ?? '').includes('missing_required_fixing'))).toBe(true);
    expect(rows.some(r => r.textContent?.includes('The snapshot does not hold'))).toBe(true);
    await user.click(screen.getByTestId('pnl-show-excluded'));
    await waitFor(() => expect(where()).toContain('tab=lines'));
    expect(where()).toContain('lstatus=excluded');
  });

  it('shows the top movers with their driver, and the passes with links', async () => {
    const user = userEvent.setup();
    await reportDone(user);
    await user.click(screen.getByTestId('pnl-tab-movers'));
    expect(screen.getAllByTestId('pnl-mover-row').length).toBeGreaterThan(5);
    expect(screen.getAllByTestId('pnl-mover-driver').map(d => d.textContent)).toContain('Market');
    await user.click(screen.getByTestId('pnl-tab-context'));
    await waitFor(() => expect(screen.getAllByTestId('pnl-pass-row')).toHaveLength(3));
    const links = screen.getAllByTestId('pnl-pass-link').map(l => l.getAttribute('href'));
    expect(links).toEqual(['/portfolio/runs/run-1', '/portfolio/runs/run-2', '/portfolio/runs/roll-pnl-1']);
    expect(screen.getByTestId('pnl-quotes-moved')).toHaveTextContent('3 of 20 frozen quotes moved');
  });

  it('without an FX rate shows per-currency figures only and draws each trade currency', async () => {
    const user = userEvent.setup();
    api.current.pnl.fx = { EUR: 1, USD: undefined };
    await reportDone(user);
    expect(screen.getByTestId('pnl-fx-missing')).toHaveTextContent('for USD');
    expect(screen.getByTestId('pnl-kpi-total')).toHaveTextContent('per currency only');
    expect(screen.getByTestId('pnl-waterfall-currency')).toHaveValue('EUR');
    expect(screen.getByTestId('pnl-waterfall-ccy-note')).toHaveTextContent('no rate to EUR');
    await user.selectOptions(screen.getByTestId('pnl-waterfall-currency'), 'USD');
    expect(where()).toContain('ccy=USD');
    expect(screen.getByTestId('pnl-legs-total')).toHaveAttribute('data-check', 'adds-up');
  });

  it('exports the lines and deletes the report', async () => {
    const user = userEvent.setup();
    await reportDone(user);
    await user.click(screen.getByTestId('pnl-export'));
    await waitFor(() => expect(calls(c => c.method === 'DOWNLOAD')).toHaveLength(1));
    expect(calls(c => c.method === 'DOWNLOAD')[0].path).toBe('/v1/pnl-reports/pnl-1/export.csv');
    await user.click(screen.getByTestId('pnl-delete'));
    await user.click(await screen.findByTestId('confirm-dialog-confirm'));
    await waitFor(() => expect(where()).toBe('/portfolio/pnl'));
    expect(calls(c => c.method === 'DELETE' && c.path === '/v1/pnl-reports/pnl-1')).toHaveLength(1);
  });

  it('shows a report that does not exist as not found', async () => {
    renderAt('/portfolio/pnl/nope');
    expect(await screen.findByText('This P&L report does not exist')).toBeInTheDocument();
  });
});

describe('P&L list', () => {
  it('lists the reports, follows the active ones to done', async () => {
    const a = api.current;
    await a.verbs.orchestratorPost('/v1/pnl-reports', { book_id: 'desk', snapshot_a_id: 'snap-18', snapshot_b_id: 'snap-19' });
    renderAt('/portfolio/pnl');
    expect(await screen.findByTestId('pnl-row-dates')).toHaveTextContent('2026-11-18 → 2026-11-19');
    await waitFor(() => expect(screen.getByTestId('pnl-row-total')).toHaveTextContent('EUR'), { timeout: 6000 });
  });
});

describe('Run page shortcut', () => {
  async function twoRuns() {
    const a = api.current;
    const ids: string[] = [];
    for (const snap of ['snap-18', 'snap-19']) {
      const res = await a.verbs.orchestratorPost('/v1/runs', { book_id: 'desk', market_snapshot_id: snap });
      const id = (res as { data: { id: string } }).data.id;
      for (let i = 0; i < 3; i++) await a.verbs.orchestratorGet(`/v1/runs/${id}`);
      ids.push(id);
    }
    return ids;
  }

  it('creates the report against the previous finished run, and reopens it next time', async () => {
    const user = userEvent.setup();
    const [a, b] = await twoRuns();
    renderAt(`/portfolio/runs/${b}`);
    await user.click(await screen.findByTestId('run-pnl-previous'));
    await waitFor(() => expect(where()).toBe('/portfolio/pnl/pnl-1'));
    const post = calls(c => c.method === 'POST' && c.path === '/v1/pnl-reports')[0] as { body?: unknown };
    expect(post.body).toEqual({ book_id: 'desk', run_a_id: a, run_b_id: b });
    cleanup();
    renderAt(`/portfolio/runs/${b}`);
    await user.click(await screen.findByTestId('run-pnl-previous'));
    await waitFor(() => expect(where()).toBe('/portfolio/pnl/pnl-1'));
    expect(calls(c => c.method === 'POST' && c.path === '/v1/pnl-reports')).toHaveLength(1);
  });

  it('says so when there is no earlier run', async () => {
    const user = userEvent.setup();
    const [a] = await twoRuns();
    renderAt(`/portfolio/runs/${a}`);
    await user.click(await screen.findByTestId('run-pnl-previous'));
    expect(await screen.findByText(/No earlier finished run of this book/)).toBeInTheDocument();
  });
});

describe('Value book coverage', () => {
  it('defaults to the latest covering snapshot and values an incomplete one only when asked', async () => {
    const user = userEvent.setup();
    api.current.state.coverage['snap-19'] = { positions: 30, covered: 20, complete: false, missing_items: [{ kind: 'index', id: 'i', name: 'Euribor 6M', positions: 10 }] };
    renderAt('/portfolio/books');
    const desk = (await screen.findAllByTestId('book-row')).find(r => r.getAttribute('data-book-name') === 'Example · Rates desk')!;
    await user.click(within(desk).getByRole('button', { name: 'Actions for Example · Rates desk' }));
    await user.click(screen.getByTestId('book-row-value'));
    const dialog = await screen.findByTestId('value-book-dialog');
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot')).toHaveValue('snap-18'));
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot-coverage')).toHaveTextContent('Covers all 30 positions.'));
    await user.selectOptions(within(dialog).getByTestId('value-book-snapshot'), 'snap-19');
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot-coverage')).toHaveTextContent('Misses 1 market object'));
    expect(within(dialog).getByTestId('value-book-submit')).toBeDisabled();
    await user.click(within(dialog).getByTestId('value-book-allow-partial'));
    await user.click(within(dialog).getByTestId('value-book-submit'));
    await waitFor(() => expect(where()).toBe('/portfolio/runs/run-1'));
    const post = calls(c => c.method === 'POST' && c.path === '/v1/runs')[0] as { body?: unknown };
    expect(post.body).toEqual({ book_id: 'desk', market_snapshot_id: 'snap-19', config: { allow_partial: true } });
  });

  it('shows the 422 snapshot_incomplete with the missing objects and builds a snapshot for the book', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    const desk = (await screen.findAllByTestId('book-row')).find(r => r.getAttribute('data-book-name') === 'Example · Rates desk')!;
    await user.click(within(desk).getByRole('button', { name: 'Actions for Example · Rates desk' }));
    await user.click(screen.getByTestId('book-row-value'));
    const dialog = await screen.findByTestId('value-book-dialog');
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot')).toHaveValue('snap-19'));
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot-coverage')).toHaveAttribute('data-complete', 'true'));
    api.current.state.coverage['snap-19'] = {
      positions: 30,
      covered: 5,
      complete: false,
      missing_items: [
        { kind: 'curve', id: 'c1', name: 'EUR ESTR', positions: 25 },
        { kind: 'vol_surface', id: 'v1', name: 'EUR swaption cube', positions: 4 },
      ],
    };
    await user.click(within(dialog).getByTestId('value-book-submit'));
    const panel = await within(dialog).findByTestId('value-book-incomplete');
    expect(within(panel).getByTestId('value-book-incomplete-summary')).toHaveTextContent('misses 2 market objects the book\'s trades read: 25 of 30 positions would be refused.');
    expect(within(panel).getAllByTestId('value-book-incomplete-item').map(li => li.textContent)).toEqual(['EUR ESTRcurveused by 25 positions', 'EUR swaption cubevol surfaceused by 4 positions']);
    expect(within(panel).getByTestId('value-book-incomplete-partial')).toHaveTextContent('Value anyway (partial)');
    // The panel builds at the refused snapshot's date (the picker's own link at the workspace date).
    expect(within(panel).getByTestId('value-book-incomplete-build')).toHaveTextContent('(2026-11-19)');
    // Read again after the refusal, the picker now says what the snapshot misses.
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot-coverage')).toHaveTextContent('Misses 2 market objects referenced by 25 positions'));
    await user.click(within(panel).getByTestId('value-book-incomplete-build'));
    const built = await waitFor(() => {
      const s = api.current.state.snapshots.find(x => !['snap-17', 'snap-18', 'snap-19'].includes(x.id));
      expect(s).toBeTruthy();
      return s!;
    });
    expect(built.as_of).toBe('2026-11-19');
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot')).toHaveValue(built.id));
    expect(within(dialog).queryByTestId('value-book-incomplete')).toBeNull();
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot-coverage')).toHaveTextContent('Covers all 30 positions.'));
    await user.click(within(dialog).getByTestId('value-book-submit'));
    await waitFor(() => expect(where()).toBe('/portfolio/runs/run-1'));
  });

  it('values anyway from the refusal', async () => {
    const user = userEvent.setup();
    renderAt('/portfolio/books');
    const desk = (await screen.findAllByTestId('book-row')).find(r => r.getAttribute('data-book-name') === 'Example · Rates desk')!;
    await user.click(within(desk).getByRole('button', { name: 'Actions for Example · Rates desk' }));
    await user.click(screen.getByTestId('book-row-value'));
    const dialog = await screen.findByTestId('value-book-dialog');
    await waitFor(() => expect(within(dialog).getByTestId('value-book-snapshot-coverage')).toHaveAttribute('data-complete', 'true'));
    api.current.state.coverage['snap-19'] = { positions: 30, covered: 20, complete: false, missing_items: [{ kind: 'index', id: 'i', name: 'Euribor 6M', positions: 10 }] };
    await user.click(within(dialog).getByTestId('value-book-submit'));
    await user.click(await within(dialog).findByTestId('value-book-incomplete-partial'));
    await waitFor(() => expect(where()).toBe('/portfolio/runs/run-1'));
    const posts = calls(c => c.method === 'POST' && c.path === '/v1/runs') as Array<{ body?: unknown }>;
    expect(posts.map(p => p.body)).toEqual([
      { book_id: 'desk', market_snapshot_id: 'snap-19' },
      { book_id: 'desk', market_snapshot_id: 'snap-19', config: { allow_partial: true } },
    ]);
  });
});
