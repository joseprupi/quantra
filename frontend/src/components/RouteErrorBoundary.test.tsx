import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import RouteErrorBoundary from './RouteErrorBoundary';

const CHUNK = 'https://app.quantra.io/assets/CurvesList-Old1.js';

function renderThrowing(err: unknown) {
  function Boom(): JSX.Element {
    throw err;
  }
  const router = createMemoryRouter(
    [{ path: '/curves', element: <Boom />, errorElement: <RouteErrorBoundary /> }],
    { initialEntries: ['/curves'] },
  );
  return render(<RouterProvider router={router} />);
}

describe('RouteErrorBoundary', () => {
  const original = window.location;
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.sessionStorage.clear();
    reload = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
    vi.restoreAllMocks();
  });

  it('reloads once on a stale chunk', () => {
    renderThrowing(new TypeError(`Failed to fetch dynamically imported module: ${CHUNK}`));
    expect(screen.getByText('Updating…')).toBeInTheDocument();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('shows the new-version message when the same chunk fails after the reload', () => {
    window.sessionStorage.setItem(`quantra:chunk-reload:${CHUNK}`, '1');
    renderThrowing(new TypeError(`Failed to fetch dynamically imported module: ${CHUNK}`));
    expect(screen.getByText('A new version of the app was deployed. Reload the page.')).toBeInTheDocument();
    expect(screen.queryByText(/Failed to fetch dynamically imported module/)).not.toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
    screen.getByRole('button', { name: 'Reload' }).click();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('shows other errors without reloading', () => {
    renderThrowing(new Error('something else broke'));
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByText('something else broke')).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });
});
