import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import CashFlowsTable, { flowValue } from './CashFlowsTable';

afterEach(cleanup);

const fixed = { payment_date: '2027-12-10', fixing_date: null, index_fixing: 0, spread: 0, rate: 0.025, amount: 250000, discount: 0.97, present_value: 243695.58 };
const floating = { payment_date: '2027-06-10', fixing_date: '2026-12-08', index_fixing: 0.0274, spread: 0, rate: 0.0274, amount: 138691.67, discount: 0.986, present_value: 136788.01 };

describe('CashFlowsTable', () => {
  it('a fixed coupon (no fixing date) has no index fixing or spread', () => {
    expect(flowValue(fixed, 'index_fixing')).toBeUndefined();
    expect(flowValue(fixed, 'spread')).toBeUndefined();
    expect(flowValue(fixed, 'rate')).toBe(0.025);
    expect(flowValue(floating, 'spread')).toBe(0);
  });

  it('the fixed leg shows no index fixing or spread column; the floating leg does', () => {
    render(<CashFlowsTable flows={[fixed]} fileName="f" />);
    expect(screen.queryByText('Index fixing (%)')).toBeNull();
    expect(screen.queryByText('Spread (bp)')).toBeNull();
    expect(screen.getByText('Rate (%)')).toBeTruthy();
    cleanup();
    render(<CashFlowsTable flows={[floating]} fileName="g" />);
    expect(screen.getByText('Index fixing (%)')).toBeTruthy();
    expect(screen.getByText('Spread (bp)')).toBeTruthy();
  });
});
