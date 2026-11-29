// The swap page's .4 pieces rendered: the observation select hides nearby /
// roll with the reason, a refusal shows on its leg, the quote-delta charts
// (one per curve) and the build cards with links to the curves.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LegEditor from './LegEditor';
import { CurveBuildCardsView, QuoteDeltasCharts } from './SwapResultView';
import { blankLeg, type LegForm } from './swapForm';

vi.mock('react-plotly.js', () => ({ default: () => null }));
vi.mock('../../market-data/commodities/RateCurvePicker', () => ({ default: () => null, useRateCurves: () => [] }));
afterEach(cleanup);

function Harness({ note }: { note?: { lead: string; engineMessage?: string; periodRow?: number; field?: string } }) {
  const [leg, setLeg] = useState<LegForm>({ ...blankLeg('Receive', 'futures', '2026-11-13'), explicitPeriods: true, periods: [{ start_date: '2026-11-01', end_date: '2026-11-30' }] });
  return (
    <MemoryRouter>
      <LegEditor index={1} leg={leg} onChange={u => setLeg(u)} onDirection={() => undefined} note={note} />
      <output data-testid="state">{JSON.stringify({ observation: leg.observation })}</output>
    </MemoryRouter>
  );
}

describe('leg editor (.4)', () => {
  it('one price per period hides nearby / roll and says why', () => {
    render(<Harness />);
    expect(screen.getByTestId('leg2-nearby')).toBeTruthy();
    fireEvent.change(screen.getByTestId('leg2-observation'), { target: { value: 'OnePricePerPeriod' } });
    expect(screen.queryByTestId('leg2-nearby')).toBeNull();
    expect(screen.queryByTestId('leg2-roll')).toBeNull();
    expect(screen.getByTestId('leg2-per-period-note').textContent).toMatch(/No nearby or roll days/);
    expect(screen.getByTestId('state').textContent).toContain('OnePricePerPeriod');
    const perDay = screen.getByTestId('leg2-quantity-basis').querySelector('option[value="PerPricingDay"]') as HTMLOptionElement;
    expect(perDay.disabled).toBe(true);
  });

  it('a refusal about this leg shows on it, with the refused period marked', () => {
    render(<Harness note={{ lead: 'Leg 2, period 1: no fixing.', engineMessage: 'swaps[0].commodity_swap.leg2.periods[0] …', periodRow: 0 }} />);
    expect(screen.getByTestId('leg2-refusal').textContent).toContain('Leg 2, period 1: no fixing.');
    expect(screen.getByTestId('leg2-period-0').getAttribute('data-refused')).toBe('yes');
  });

  it('a refusal on an exact field (leg_field) shows on that field, not above the leg', () => {
    render(<Harness note={{ lead: 'Leg 2 reads one price per period.', field: 'price.observation' }} />);
    const note = screen.getByTestId('leg2-refusal');
    expect(note.getAttribute('data-field')).toBe('price.observation');
    expect(screen.getByTestId('leg2-observation').parentElement!.contains(note)).toBe(true);
    expect(screen.getByTestId('leg2-observation').getAttribute('aria-invalid')).toBe('true');
    cleanup();
    render(<Harness note={{ lead: 'Leg 2 is a fixed price.', field: 'price_type' }} />);
    expect(screen.getByTestId('leg2-kind').parentElement!.contains(screen.getByTestId('leg2-refusal'))).toBe(true);
    expect(screen.getAllByTestId('leg2-refusal')).toHaveLength(1);
  });
});

describe('result (.4)', () => {
  it('quote deltas: one chart per curve, linked to it', () => {
    render(
      <MemoryRouter>
        <QuoteDeltasCharts
          revision="r"
          deltas={[
            { curve_id: 'SYN_CL', commodity_curve_id: 'cl-1', name: 'SYN_CL built', month: '2027-01', delta: 10 },
            { curve_id: 'SYN_CL', commodity_curve_id: 'cl-1', name: 'SYN_CL built', average_quote: 0, delta: 20 },
            { curve_id: 'SYN_SPOT', date: '2026-12-31', delta: -5 },
          ]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('quote-deltas').getAttribute('data-groups')).toBe('2');
    const charts = screen.getAllByTestId('quote-deltas-chart');
    expect(charts.map(c => c.getAttribute('data-bars'))).toEqual(['2', '1']);
    expect(screen.getByRole('link', { name: 'SYN_CL built' }).getAttribute('href')).toBe('/commodity-curves/cl-1');
  });

  it('build cards: status, fragility and a link per built curve', () => {
    render(
      <MemoryRouter>
        <CurveBuildCardsView
          response={
            {
              result: { npv: 0, legs: [] },
              commodity_curves: [{ commodity_curve_id: 'cl-1', name: 'SYN_CL built', contract_id: 'SYN_CL', currency: 'USD', unit: 'bbl', report: { status: 'Unique', max_repricing_difference: 0 } }],
              spot_prices: [],
              discount_curves: [],
              curve_builds: [{ id: 'SYN_CL', kind: 'commodity_curve', name: 'SYN_CL built', commodity_curve_id: 'cl-1', role: 'leg', status: 'Unique', max_repricing_difference: 0, max_sensitivity: 2.5 }],
            } as never
          }
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('curve-build-cards').getAttribute('data-count')).toBe('1');
    expect(screen.getByTestId('curve-build-status').textContent).toBe('Unique');
    expect(screen.getByTestId('curve-build-link').getAttribute('href')).toBe('/commodity-curves/cl-1');
    expect(screen.getByTestId('fragility-badge').getAttribute('data-fragility')).toBeTruthy();
  });
});
