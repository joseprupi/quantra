// The Valuations tab: empty state, summary, rows with run / snapshot links,
// filters sent to the server, measures, compare of two rows.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import type { TradeValuation, TradeValuationPage } from '../../lib/api/valuations';

const calls = vi.hoisted(() => ({ paths: [] as string[], page: null as unknown }));
vi.mock('../../lib/api/orchestrator', () => ({
  orchestratorGet: async (p: string) => {
    calls.paths.push(p);
    return { ok: true, data: calls.page, duration_ms: 1 };
  },
}));
vi.mock('react-plotly.js', () => ({ default: () => <div data-testid="plot" /> }));

import ValuationsPanel from './ValuationsPanel';

const v = (over: Partial<TradeValuation>): TradeValuation => ({
  history_id: 'h',
  priced_at: '2026-11-20T10:00:00Z',
  status: 'priced',
  source: 'manual',
  priced_trade_id: 't',
  measures: {},
  ...over,
});

function page(items: TradeValuation[]): TradeValuationPage {
  return {
    items,
    page: { limit: 1000, offset: 0, has_more: false, total: items.length, total_exact: true },
    summary: {
      count: items.length,
      priced: items.filter(i => i.status === 'priced').length,
      refused: items.filter(i => i.status === 'refused').length,
      failed: 0,
      first_as_of: items[items.length - 1]?.as_of ?? null,
      last_as_of: items[0]?.as_of ?? null,
      last_npv: items[0]?.npv ?? null,
      last_npv_as_of: items[0]?.as_of ?? null,
      last_currency: 'EUR',
      previous_as_of: items[1]?.as_of ?? null,
      previous_npv: items[1]?.npv ?? null,
      change: items.length > 1 ? (items[0].npv ?? 0) - (items[1].npv ?? 0) : null,
    },
  };
}

const show = () =>
  render(
    <MemoryRouter>
      <ValuationsPanel entityPath="/v1/swaps/ir" entityId="rec-1" />
    </MemoryRouter>,
  );

afterEach(() => {
  cleanup();
  calls.paths = [];
});

describe('ValuationsPanel', () => {
  it('explains where valuations come from when there is none', async () => {
    calls.page = page([]);
    show();
    expect(await screen.findByTestId('valuations-empty')).toHaveTextContent('click Price on this page');
    expect(screen.getByRole('link', { name: 'Portfolio → Runs' })).toHaveAttribute('href', '/portfolio/runs');
    expect(calls.paths[0]).toBe('/v1/swaps/ir/rec-1/valuations?limit=1000&offset=0');
  });

  it('lists the rows, links runs and snapshots, compares two rows', async () => {
    calls.page = page([
      v({ history_id: 'r1', as_of: '2026-11-19', npv: 1200, currency: 'EUR', change: 200, previous_as_of: '2026-11-18', source: 'run', run_id: 'run-9', book_name: 'Desk', market_snapshot_id: 'snap-1', snapshot_name: 'EOD 19', measures: { fair_rate: 0.031 }, trade_version: 2 }),
      v({ history_id: 'm1', as_of: '2026-11-18', npv: 1000, currency: 'EUR', measures: { fair_rate: 0.03 }, request_id: 'rid-1', trade_version: 2 }),
      v({ history_id: 'x1', as_of: '2026-11-17', status: 'refused', error: { code: 'missing_required_fixing', message: 'no fixing' } }),
    ]);
    show();
    const table = await screen.findByTestId('valuations-table');
    const rows = within(table).getAllByTestId('valuation-row');
    expect(rows).toHaveLength(3);
    expect(screen.getByTestId('valuations-last-npv')).toHaveTextContent('1,200.00 EUR');
    expect(screen.getByText('Last NPV (2026-11-19)')).toBeInTheDocument();
    expect(screen.getByTestId('valuations-count')).toHaveTextContent('3');
    expect(screen.getByTestId('valuations-chart')).toHaveAttribute('data-points', '2');
    expect(within(rows[0]).getByTestId('valuation-run-link')).toHaveAttribute('href', '/portfolio/runs/run-9');
    expect(within(rows[0]).getByTestId('valuation-snapshot-link')).toHaveAttribute('href', '/market-data/snapshots/snap-1');
    expect(rows[0]).toHaveTextContent('+200.00');
    expect(within(rows[1]).getByTestId('valuation-investigate')).toHaveAttribute('href', '/investigate?request_id=rid-1');
    expect(within(rows[2]).getByTestId('valuation-status')).toHaveTextContent('Not valued');

    const user = userEvent.setup();
    await user.click(within(rows[2]).getByTestId('valuation-expand'));
    expect(screen.getByText('no fixing')).toBeInTheDocument();

    expect(screen.getByTestId('valuations-compare-button')).toBeDisabled();
    await user.click(within(rows[0]).getByTestId('valuation-pick'));
    await user.click(within(rows[1]).getByTestId('valuation-pick'));
    await user.click(screen.getByTestId('valuations-compare-button'));
    const compare = screen.getByTestId('valuations-compare');
    expect(compare).toHaveTextContent('Compare 2026-11-18');
    const npv = within(compare).getAllByTestId('compare-row')[0];
    expect(npv).toHaveTextContent('npv');
    expect(npv).toHaveTextContent('+200.00');
  });

  it('sends the filters', async () => {
    calls.page = page([v({ as_of: '2026-11-18', npv: 1 })]);
    show();
    await screen.findByTestId('valuations-table');
    const user = userEvent.setup();
    await user.selectOptions(screen.getByTestId('valuations-source'), 'run');
    await waitFor(() => expect(calls.paths[calls.paths.length - 1]).toContain('source=run'));
    await user.click(screen.getByTestId('valuations-latest'));
    await waitFor(() => expect(calls.paths[calls.paths.length - 1]).toContain('latest=true'));
  });
});
