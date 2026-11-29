// The Validate charts render from the response blocks and light up the bid/ask
// vol bars and the local vol scan only when the fields exist. SYNTHETIC
// fixture (engine response with the fields); the absent cases strip them.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import validateResult from './fixtures/synthetic_ndx_svi_validate_result.json';
import type { ValidateResult } from './types';
import { AtmErrorChart, LocalVolMap, McErrorChart, ResidualMap } from './ValidationCharts';

vi.mock('react-plotly.js', () => ({ default: () => null }));
afterEach(cleanup);

const v = validateResult as unknown as ValidateResult;
const edges = v.inputs_echo!.maturity_edges;

describe('Validate charts', () => {
  it('residual map: spread bars only when the response carries bid/ask vols', () => {
    const bare = v.fit!.quotes!.map(({ bid_vol: _b, ask_vol: _a, ...q }) => q);
    const { rerender } = render(<ResidualMap quotes={bare} maturityEdges={edges} />);
    expect(screen.getByTestId('eq-chart-residuals-caption')).toHaveTextContent('Spread bars appear');
    expect(screen.getByTestId('eq-residuals-plot')).toHaveAttribute('data-bars', '0');
    rerender(<ResidualMap quotes={v.fit!.quotes} maturityEdges={edges} />);
    expect(screen.getByTestId('eq-chart-residuals-caption')).toHaveTextContent("each quote's bid/ask in vol points");
    expect(screen.getByTestId('eq-residuals-plot')).toHaveAttribute('data-bars', String(v.fit!.quotes!.length));
  });

  it('residual filters change the plotted count', () => {
    render(<ResidualMap quotes={v.fit!.quotes} maturityEdges={edges} />);
    const all = v.fit!.quotes!.length;
    expect(screen.getByTestId('eq-residuals-plot')).toHaveAttribute('data-points', String(all));
    fireEvent.change(screen.getByTestId('eq-residuals-from'), { target: { value: '2026-11-20' } });
    const later = v.fit!.quotes!.filter((q) => q.expiry >= '2026-11-20').length;
    expect(screen.getByTestId('eq-residuals-plot')).toHaveAttribute('data-points', String(later));
    fireEvent.change(screen.getByTestId('eq-residuals-type'), { target: { value: 'Call' } });
    const calls = v.fit!.quotes!.filter((q) => q.expiry >= '2026-11-20' && q.option_type === 'Call').length;
    expect(screen.getByTestId('eq-residuals-plot')).toHaveAttribute('data-points', String(calls));
  });

  it('ATM and Monte Carlo charts hide when their blocks are absent', () => {
    render(<><AtmErrorChart atm={undefined} /><McErrorChart quotes={undefined} maturityEdges={edges} /></>);
    expect(screen.queryByTestId('eq-chart-atm')).toBeNull();
    expect(screen.queryByTestId('eq-chart-mc')).toBeNull();
  });

  it('Monte Carlo unit switch changes the caption', () => {
    render(<McErrorChart quotes={v.simulation!.quotes} maturityEdges={edges} />);
    expect(screen.getByTestId('eq-chart-mc-caption')).toHaveTextContent('in standard errors');
    fireEvent.change(screen.getByTestId('eq-mc-unit'), { target: { value: 'pts' } });
    expect(screen.getByTestId('eq-chart-mc-caption')).toHaveTextContent('vol points');
  });

  it('local vol map: nothing without the grid; strips, refusals and the minimum with it', () => {
    const { rerender } = render(<LocalVolMap rows={undefined} check={v.arbitrage?.local_vol_check} />);
    expect(screen.queryByTestId('eq-chart-localvol')).toBeNull();
    const rows = v.arbitrage!.local_vol_grid!.rows;
    rerender(<LocalVolMap rows={rows} check={v.arbitrage?.local_vol_check} />);
    const plot = screen.getByTestId('eq-localvol-plot');
    expect(plot).toHaveAttribute('data-rows', String(rows.length));
    expect(plot).toHaveAttribute('data-points', String(rows.length * 201));
    expect(plot).toHaveAttribute('data-refused', '0');
    expect(plot).toHaveAttribute('data-min', 'yes');
    expect(screen.getByTestId('eq-chart-localvol-caption')).toHaveTextContent('Red cross = refused point');
    rerender(
      <LocalVolMap
        rows={[{ time: 0.1, strikes: [90, 100, 110], local_vols: [0.2, 0, 0.25], refused: [1] }]}
        check={undefined}
      />,
    );
    expect(screen.getByTestId('eq-localvol-plot')).toHaveAttribute('data-points', '2');
    expect(screen.getByTestId('eq-localvol-plot')).toHaveAttribute('data-refused', '1');
    expect(screen.getByTestId('eq-localvol-plot')).toHaveAttribute('data-min', 'no');
  });
});
