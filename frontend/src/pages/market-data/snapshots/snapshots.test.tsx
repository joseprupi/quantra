// Market snapshots: the list (status chip, counts), "New snapshot" (scope all
// or picked items at their versions) and the detail page (items with names and
// links, quotes paged and searched, refreeze, read-only notice).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { createFakePortfolioApi, type FakePortfolioApi } from '../../../test/fakePortfolioApi';

const api = vi.hoisted(() => ({ current: null as unknown as FakePortfolioApi }));
vi.mock('../../../lib/api/orchestrator', async orig => ({
  ...(await orig<typeof import('../../../lib/api/orchestrator')>()),
  orchestratorGet: (p: string) => api.current.verbs.orchestratorGet(p),
  orchestratorPost: (p: string, b: unknown) => api.current.verbs.orchestratorPost(p, b),
  orchestratorPatch: (p: string, b: unknown) => api.current.verbs.orchestratorPatch(p, b),
  orchestratorDelete: (p: string) => api.current.verbs.orchestratorDelete(p),
}));
vi.mock('../../../components/Header', () => ({ default: () => null }));
vi.mock('../../../lib/asOfDate', async orig => ({
  ...(await orig<typeof import('../../../lib/asOfDate')>()),
  getAsOfDate: () => '2026-11-19',
}));

import SnapshotsList from './SnapshotsList';
import NewSnapshot, { snapshotCreateBody } from './NewSnapshot';
import SnapshotDetail from './SnapshotDetail';
import type { MarketObjectRow } from '../../../lib/portfolio/marketObjects';

const T = '2026-11-20T00:00:00Z';

afterEach(cleanup);
beforeEach(() => {
  api.current = createFakePortfolioApi();
  api.current.state.snapshots.push(
    { id: 'eod', name: 'Example · EOD 2026-11-19', as_of: '2026-11-19', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T, frozen_at: T, version: 1, item_count: 2, quote_count: 120 },
    { id: 'wip', name: 'Desk check', as_of: '2026-11-18', status: 'building', source: 'manual', created_at: T, updated_at: T, version: 1 },
  );
  api.current.state.items.eod = [
    { kind: 'curve', id: 'c1', version: 3 },
    { kind: 'vol_surface', id: 'v1', version: 1, name: 'EUR SABR cube' },
  ];
  api.current.state.lists['/v1/curves'] = [{ id: 'c1', name: 'EUR ESTR', version: 4, reference_date: '2026-11-19' }];
  api.current.state.quotes.eod = Array.from({ length: 120 }, (_, i) => ({
    canonical_id: i < 60 ? `EUR.OIS.ESTR.${i}Y.PAR` : `USD.TSY.${i}Y.YIELD`,
    as_of: '2026-11-19',
    value: 0.02 + i / 10_000,
    source: 'synthetic',
  }));
});

const renderAt = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/market-data/snapshots" element={<SnapshotsList />} />
        <Route path="/market-data/snapshots/new" element={<NewSnapshot loadObjects={loadObjects} />} />
        <Route path="/market-data/snapshots/:id" element={<SnapshotDetail />} />
      </Routes>
    </MemoryRouter>,
  );

const OBJECTS: MarketObjectRow[] = [
  { kind: 'curve', id: 'c1', name: 'EUR ESTR', version: 4, date: '2026-11-19' },
  { kind: 'curve', id: 'c2', name: 'USD SOFR (tomorrow)', version: 2, date: '2026-11-21' },
  { kind: 'credit_curve', id: 'cc1', name: 'Acme CDS', version: 1, date: '2026-11-19' },
];
const loadObjects = () => Promise.resolve({ rows: OBJECTS, failed: [] });

describe('snapshotCreateBody', () => {
  it('scope all, or the picked items at the versions shown', () => {
    expect(snapshotCreateBody({ name: ' EOD ', asOf: '2026-11-19', note: '', scope: 'all', picked: [] })).toEqual({ name: 'EOD', as_of: '2026-11-19', scope: 'all' });
    expect(snapshotCreateBody({ name: 'X', asOf: '2026-11-19', note: 'n', scope: 'pick', picked: OBJECTS.slice(0, 1) })).toEqual({
      name: 'X',
      as_of: '2026-11-19',
      note: 'n',
      items: [{ kind: 'curve', id: 'c1', version: 4 }],
    });
  });
});

describe('SnapshotsList', () => {
  it('lists status, source and counts', async () => {
    renderAt('/market-data/snapshots');
    const rows = await screen.findAllByTestId('entity-list-row');
    expect(rows[0]).toHaveTextContent('Example · EOD 2026-11-19');
    expect(rows[0]).toHaveTextContent('Frozen');
    expect(rows[0]).toHaveTextContent('End of day (automatic)');
    expect(rows[0]).toHaveTextContent('120');
    expect(rows[1]).toHaveTextContent('Building');
  });
});

describe('NewSnapshot', () => {
  it('builds every live object (scope all) and opens the snapshot', async () => {
    const user = userEvent.setup();
    renderAt('/market-data/snapshots/new');
    expect(screen.getByTestId('snapshot-name')).toHaveValue('Snapshot 2026-11-19');
    await user.click(screen.getByTestId('snapshot-create'));
    await screen.findByTestId('snapshot-asof-value');
    expect(api.current.calls.find(c => c.method === 'POST')).toMatchObject({ path: '/v1/market-snapshots', body: { name: 'Snapshot 2026-11-19', as_of: '2026-11-19', scope: 'all' } });
  });

  it('picks objects, warns about one dated after the as-of, and sends their versions', async () => {
    const user = userEvent.setup();
    renderAt('/market-data/snapshots/new');
    await user.click(screen.getByTestId('snapshot-scope-pick'));
    expect(screen.getByTestId('snapshot-create')).toBeDisabled();
    await screen.findAllByTestId('snapshot-pick');
    await user.click(screen.getByRole('checkbox', { name: /EUR ESTR/ }));
    await user.click(screen.getByRole('checkbox', { name: /USD SOFR/ }));
    expect(screen.getByTestId('snapshot-picked-count')).toHaveTextContent('2 picked');
    expect(screen.getByText(/Dated after the as-of 2026-11-19/)).toHaveTextContent('USD SOFR (tomorrow)');
    await user.click(screen.getByTestId('snapshot-create'));
    await waitFor(() => expect(api.current.calls.find(c => c.method === 'POST')).toBeTruthy());
    expect((api.current.calls.find(c => c.method === 'POST')!.body as { items: unknown[] }).items).toEqual([
      { kind: 'curve', id: 'c1', version: 4 },
      { kind: 'curve', id: 'c2', version: 2 },
    ]);
  });
});

describe('SnapshotDetail', () => {
  it('shows the summary, the pinned items with names and links, and a read-only notice', async () => {
    renderAt('/market-data/snapshots/eod');
    expect(await screen.findByTestId('snapshot-asof-value')).toHaveTextContent('2026-11-19');
    expect(screen.getByTestId('snapshot-quote-count')).toHaveTextContent('120');
    expect(screen.getByTestId('snapshot-readonly')).toBeInTheDocument();
    const items = await screen.findAllByTestId('snapshot-item-row');
    await waitFor(() => expect(items[0]).toHaveTextContent('EUR ESTR'));
    expect(within(items[0]).getByRole('link', { name: 'EUR ESTR' })).toHaveAttribute('href', '/curves/c1');
    expect(items[0]).toHaveTextContent('v3');
    expect(within(items[1]).getByRole('link', { name: 'EUR SABR cube' })).toHaveAttribute('href', '/vol-surfaces/v1');
  });

  it('lists the items dated after the as-of and the unresolved quotes', async () => {
    Object.assign(api.current.state.snapshots[0], {
      warnings: [{ code: 'snapshot_item_after_as_of', kind: 'curve', id: 'c1', name: 'EUR ESTR', field: 'reference_date', date: '2026-11-20', as_of: '2026-11-19' }],
      unresolved_quotes: [{ canonical_id: 'EUR.OIS.ESTR.99Y.PAR', as_of: '2026-11-19', reason: 'not found' }],
    });
    renderAt('/market-data/snapshots/eod');
    const warning = await screen.findByTestId('snapshot-warning');
    expect(warning).toHaveTextContent('EUR ESTR');
    expect(warning).toHaveTextContent('reference_date 2026-11-20');
    expect(within(warning).getByRole('link', { name: 'EUR ESTR' })).toHaveAttribute('href', '/curves/c1');
    expect(screen.getByTestId('snapshot-unresolved-quote')).toHaveTextContent('EUR.OIS.ESTR.99Y.PAR at 2026-11-19: not found');
  });

  it('shows no build issues for a clean snapshot', async () => {
    renderAt('/market-data/snapshots/eod');
    await screen.findByTestId('snapshot-asof-value');
    expect(screen.queryByTestId('snapshot-build-issues')).toBeNull();
  });

  it('pages and searches the quotes', async () => {
    const user = userEvent.setup();
    renderAt('/market-data/snapshots/eod');
    await waitFor(() => expect(screen.getAllByTestId('snapshot-quote-row')).toHaveLength(50));
    const next = screen.getAllByRole('button', { name: 'Next' });
    await user.click(next[next.length - 1]);
    await waitFor(() => expect(screen.getAllByTestId('snapshot-quote-row')[0]).toHaveTextContent('EUR.OIS.ESTR.50Y.PAR'));
    await user.type(screen.getByTestId('snapshot-quotes-search'), 'usd.tsy');
    await waitFor(() => expect(screen.getAllByTestId('snapshot-quote-row')[0]).toHaveTextContent('USD.TSY.60Y.YIELD'));
    expect(api.current.calls.some(c => c.path.includes('/quotes?') && c.path.includes('q=usd.tsy'))).toBe(true);
  });

  it('refreezes after a confirmation', async () => {
    const user = userEvent.setup();
    renderAt('/market-data/snapshots/eod');
    await user.click(await screen.findByTestId('snapshot-refreeze'));
    await user.click(screen.getByTestId('confirm-dialog-confirm'));
    await screen.findByText('Refroze the quote values at 2026-11-19.');
    expect(api.current.calls.some(c => c.method === 'POST' && c.path === '/v1/market-snapshots/eod:refreeze')).toBe(true);
  });

  it('edits only the name and note', async () => {
    const user = userEvent.setup();
    renderAt('/market-data/snapshots/eod');
    const note = await screen.findByLabelText('Note');
    await user.type(note, 'month end');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.current.calls.find(c => c.method === 'PATCH')).toMatchObject({ path: '/v1/market-snapshots/eod', body: { name: 'Example · EOD 2026-11-19', note: 'month end' } }));
  });
});
