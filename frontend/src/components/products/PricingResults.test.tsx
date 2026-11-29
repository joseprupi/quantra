import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import PricingResults, { bondFlowLegs } from './PricingResults';

afterEach(() => cleanup());

describe('PricingResults (bond result panel)', () => {
  it('shows the NPV with its currency, the face amount and the prices per 100', () => {
    render(
      <MemoryRouter>
        <PricingResults loading={false} error={null} result={{ npv: 101.5, clean_price: 99.25, yield: 0.041 }} currency="USD" faceAmount={100} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('result-npv')).toHaveTextContent('101.5000 USD');
    expect(screen.getByTestId('result-npv-note')).toHaveTextContent('face amount of 100 USD');
    expect(screen.getByText('Clean price (per 100)')).toBeInTheDocument();
    // The run's trace and timing are on the price bar, not on the result.
    expect(screen.queryByRole('link', { name: 'View trace' })).not.toBeInTheDocument();
  });

  it('maps the bond flows onto one leg of the shared flows card', () => {
    const legs = bondFlowLegs({
      flows: [
        { flow_type: 'FlowInterest', flow: { amount: 2.5, date: '2027-01-01', accrual_start_date: '2026-07-01', accrual_end_date: '2027-01-01', discount: 0.98 } },
        { flow_type: 'FlowNotional', flow: { amount: 100, date: '2027-01-01', discount: 0.98 } },
      ],
    });
    expect(legs).toHaveLength(1);
    expect(legs[0].flows[0]).toMatchObject({ type: 'Interest', payment_date: '2027-01-01', accrual_start_date: '2026-07-01', amount: 2.5 });
    expect(legs[0].flows[1]).toMatchObject({ type: 'Notional', amount: 100 });
    expect(bondFlowLegs(null)).toEqual([]);
  });
});
