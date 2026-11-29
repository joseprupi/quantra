// The Portfolio menu: Books, Runs and P&L, with Risk shown for the next phase but
// not navigable; Snapshots under Market data.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

vi.mock('./AsOfDatePicker', () => ({ default: () => null }));

import Header from './Header';

afterEach(cleanup);

describe('Header — Portfolio', () => {
  it('links Books, Runs and P&L and greys out Risk', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );
    const nav = screen.getByRole('navigation', { name: 'Main' });
    await user.click(within(nav).getByRole('button', { name: 'Portfolio' }));
    expect(within(nav).getByRole('link', { name: 'Books' })).toHaveAttribute('href', '/portfolio/books');
    expect(within(nav).getByRole('link', { name: 'Runs' })).toHaveAttribute('href', '/portfolio/runs');
    expect(within(nav).getByRole('link', { name: 'P&L' })).toHaveAttribute('href', '/portfolio/pnl');
    const disabled = within(nav).getAllByTestId('nav-disabled');
    expect(disabled.map(d => d.textContent)).toEqual(['Risk (next phase)']);
    disabled.forEach(d => expect(d).toHaveAttribute('aria-disabled', 'true'));
    await user.click(within(nav).getByRole('button', { name: 'Market data' }));
    expect(within(nav).getByRole('link', { name: 'Snapshots' })).toHaveAttribute('href', '/market-data/snapshots');
  });

  it('Volatility: the saved surfaces list, one workbench entry, swaption models', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );
    const nav = screen.getByRole('navigation', { name: 'Main' });
    await user.click(within(nav).getByRole('button', { name: 'Volatility' }));
    expect(within(nav).getByRole('link', { name: 'Vol surfaces' })).toHaveAttribute('href', '/vol-surfaces');
    expect(within(nav).getByRole('link', { name: 'Vol workbench' })).toHaveAttribute('href', '/vol-workbench');
    expect(within(nav).getByRole('link', { name: 'Swaption models' })).toHaveAttribute('href', '/models/swaption');
    expect(within(nav).queryByRole('link', { name: /Equity vol from option quotes/ })).not.toBeInTheDocument();
  });
});
