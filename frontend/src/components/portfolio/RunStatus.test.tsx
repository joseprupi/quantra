import { describe, expect, it, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { RunProgressBar } from './RunStatus';

afterEach(cleanup);

describe('RunProgressBar', () => {
  it('a sensitivity run counts the base and every scenario', () => {
    render(
      <RunProgressBar
        status="running"
        progress={{ total: 1000, done: 1000, priced: 950, refused: 50, failed: 0, timed_out: 0, scenarios: 40, scenario_total: 40000, scenario_done: 10000, overall_total: 41000, overall_done: 11000 }}
      />,
    );
    const bar = screen.getByTestId('run-progress');
    expect(bar).toHaveAttribute('data-done', '11000');
    expect(bar).toHaveAttribute('data-total', '41000');
    expect(bar).toHaveTextContent('11,000 of 41,000 valuations (1,000 trades × 41: base and 40 scenarios) · 26%');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '11000');
  });

  it('a valuation run reads trades as before', () => {
    render(<RunProgressBar status="running" progress={{ total: 200, done: 50, priced: 40, refused: 10, failed: 0, timed_out: 0, scenarios: 0, scenario_total: 0, scenario_done: 0, overall_total: 200, overall_done: 50 }} />);
    expect(screen.getByTestId('run-progress')).toHaveTextContent('50 of 200 trades · 25%');
  });
});
