import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { usePricingPreflight } from './PricingDateCheck';
import type { DatedEntity } from '../../lib/dateCoherence';

function Harness({ entities, initialAsOf, price }: { entities: DatedEntity[]; initialAsOf: string; price: () => void }) {
  const [asOf, setAsOf] = useState(initialAsOf);
  const preflight = usePricingPreflight({ asOf, entities, onSetAsOf: setAsOf, price });
  return (
    <div>
      <span data-testid="as-of">{asOf}</span>
      {preflight.panel}
      <button onClick={preflight.requestPrice}>Price</button>
    </div>
  );
}

const later: DatedEntity = { kind: 'curve', name: 'EUR SABR example disc', date: '2026-07-29', inlineRates: true };

describe('usePricingPreflight', () => {
  afterEach(cleanup);

  it('prices straight away when every input is dated on or before the As-Of', () => {
    const price = vi.fn();
    render(<Harness entities={[later]} initialAsOf="2026-07-29" price={price} />);
    expect(screen.queryByTestId('pricing-date-check')).toBeNull();
    fireEvent.click(screen.getByText('Price'));
    expect(price).toHaveBeenCalledTimes(1);
  });

  it('names the later-dated input, holds the price click, and moves the As-Of on request', () => {
    const price = vi.fn();
    render(<Harness entities={[later]} initialAsOf="2026-02-09" price={price} />);
    const panel = screen.getByTestId('pricing-date-check');
    expect(panel.textContent).toContain('Curve “EUR SABR example disc” is dated 2026-07-29.');
    fireEvent.click(screen.getByText('Price'));
    expect(price).not.toHaveBeenCalled();
    expect(screen.getByTestId('pricing-date-check').textContent).toContain('pricing held');

    fireEvent.click(screen.getByRole('button', { name: 'Set As-Of to 2026-07-29' }));
    expect(screen.getByTestId('as-of').textContent).toBe('2026-07-29');
    expect(screen.queryByTestId('pricing-date-check')).toBeNull();
    fireEvent.click(screen.getByText('Price'));
    expect(price).toHaveBeenCalledTimes(1);
  });

  it('"Price anyway" sends the request unchanged', () => {
    const price = vi.fn();
    render(<Harness entities={[later]} initialAsOf="2026-02-09" price={price} />);
    fireEvent.click(screen.getByRole('button', { name: 'Price anyway' }));
    expect(price).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('as-of').textContent).toBe('2026-02-09');
  });

  it('shows a soft note (no block) for an inline curve dated more than a year before', () => {
    const price = vi.fn();
    const old: DatedEntity = { kind: 'curve', name: 'USD SOFR OIS example', date: '2025-01-15', inlineRates: true };
    render(<Harness entities={[old]} initialAsOf="2026-11-12" price={price} />);
    expect(screen.getByTestId('pricing-date-note').textContent).toBe(
      'Curve “USD SOFR OIS example” is dated 2025-01-15; the helpers are built from that date.',
    );
    fireEvent.click(screen.getByText('Price'));
    expect(price).toHaveBeenCalledTimes(1);
  });

  it('warns before pricing on a tenor-based curve dated after the As-Of, without holding the click', () => {
    const price = vi.fn();
    const anchored: DatedEntity = { kind: 'curve', name: 'Example · EUR ESTR discount', date: '2026-12-03', inlineRates: false, anchorsAtAsOf: true };
    render(<Harness entities={[anchored]} initialAsOf="2025-01-15" price={price} />);
    const warning = screen.getByTestId('pricing-date-warning');
    expect(warning.textContent).toContain('dated after the As-Of 2025-01-15');
    expect(screen.getByTestId('pricing-date-warning-item').textContent).toBe(
      'Curve “Example · EUR ESTR discount” is dated 2026-12-03; it is rebuilt at 2025-01-15 from the market quotes of 2025-01-15.',
    );
    expect(screen.queryByTestId('pricing-date-check')).toBeNull();
    fireEvent.click(screen.getByText('Price'));
    expect(price).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('pricing-date-warning-set'));
    expect(screen.getByTestId('as-of').textContent).toBe('2026-12-03');
    expect(screen.queryByTestId('pricing-date-warning')).toBeNull();
  });
});
