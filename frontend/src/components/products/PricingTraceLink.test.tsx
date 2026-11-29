import { MemoryRouter } from 'react-router-dom';
// The pricing-trace doorway on a successful pricing card.
import { afterEach, describe, expect, it } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import PricingTraceLink from './PricingTraceLink';

describe('PricingTraceLink', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders the request id and a "View trace" link to /investigate', () => {
    render(<MemoryRouter><PricingTraceLink requestId="rid-demo/1" /></MemoryRouter>);

    const link = screen.getByRole('link', { name: 'View trace' });
    expect(link).toHaveAttribute('href', '/investigate?request_id=rid-demo%2F1');
    expect(screen.getByText('rid-demo/1')).toBeInTheDocument();
  });

  it('renders nothing without a request id', () => {
    const { container } = render(<MemoryRouter><PricingTraceLink /></MemoryRouter>);

    expect(screen.queryByRole('link', { name: 'View trace' })).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });
});
