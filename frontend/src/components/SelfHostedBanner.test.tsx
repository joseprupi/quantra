import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// Hoisted mock: the real-data probe.
const { fetchDefaultAsOfInfoMock, fetchLoadedPublicFeedsMock } = vi.hoisted(() => ({
  fetchDefaultAsOfInfoMock: vi.fn(),
  fetchLoadedPublicFeedsMock: vi.fn(),
}));
vi.mock('../lib/latestRealDate', () => ({
  fetchDefaultAsOfInfo: fetchDefaultAsOfInfoMock,
  fetchLoadedPublicFeeds: fetchLoadedPublicFeedsMock,
}));

import SelfHostedBanner, { SELF_HOSTED_BANNER_NO_DATA } from './SelfHostedBanner';

const info = (market_data_date: string | null, as_of: string | null = market_data_date) => ({
  as_of,
  source: 'examples',
  market_data_date,
  examples_date: as_of,
  families: {},
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SelfHostedBanner (data-source banner, provenance-aware)', () => {
  it('shows the honest no-data-yet copy when no real data is present', async () => {
    fetchDefaultAsOfInfoMock.mockResolvedValue(null);
    fetchLoadedPublicFeedsMock.mockResolvedValue([]);
    render(<SelfHostedBanner />);
    const banner = screen.getByTestId('self-hosted-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveTextContent(SELF_HOSTED_BANNER_NO_DATA);
    // The empty-state copy must NOT claim synthetic data or real prices exist.
    expect(SELF_HOSTED_BANNER_NO_DATA).toBe('No public market data loaded yet: the feeds load on start and then daily.');
    expect(SELF_HOSTED_BANNER_NO_DATA).not.toMatch(/synthetic data/i);
  });

  it('upgrades to the real public-data copy once data is ingested (no "synthetic")', async () => {
    fetchDefaultAsOfInfoMock.mockResolvedValue(info('2026-07-14'));
    fetchLoadedPublicFeedsMock.mockResolvedValue([]);
    render(<SelfHostedBanner />);
    await waitFor(() =>
      expect(screen.getByTestId('self-hosted-banner')).toHaveTextContent(
        'Public market data loaded up to 2026-07-14 · sources in the Quote Book',
      ),
    );
    expect(screen.getByTestId('self-hosted-banner')).not.toHaveTextContent(/FRED|synthetic/i);
  });

  it('names only the loaded feeds: Bank of England off', async () => {
    fetchDefaultAsOfInfoMock.mockResolvedValue(info('2026-11-25'));
    fetchLoadedPublicFeedsMock.mockResolvedValue(['US Treasury', 'ECB']);
    render(<SelfHostedBanner />);
    await waitFor(() =>
      expect(screen.getByTestId('self-hosted-banner')).toHaveTextContent(
        'Public market data loaded up to 2026-11-25 from US Treasury, ECB · series in the Quote Book',
      ),
    );
    expect(screen.getByTestId('self-hosted-banner')).not.toHaveTextContent(/Bank of England|FRED/);
  });

  it('names the Bank of England when its feeds are on', async () => {
    fetchDefaultAsOfInfoMock.mockResolvedValue(info('2026-11-25'));
    fetchLoadedPublicFeedsMock.mockResolvedValue(['Bank of England', 'US Treasury', 'ECB']);
    render(<SelfHostedBanner />);
    await waitFor(() =>
      expect(screen.getByTestId('self-hosted-banner')).toHaveTextContent(
        'from Bank of England, US Treasury, ECB',
      ),
    );
  });

  it('a feed without curve data still counts as loaded (no "no data" text)', async () => {
    fetchDefaultAsOfInfoMock.mockResolvedValue(info(null, '2025-01-15'));
    fetchLoadedPublicFeedsMock.mockResolvedValue(['ECB']);
    render(<SelfHostedBanner />);
    await waitFor(() =>
      expect(screen.getByTestId('self-hosted-banner')).toHaveTextContent(
        'Public market data loaded from ECB; no curve data (US Treasury) yet: pricing defaults to 2025-01-15, the date of the examples',
      ),
    );
    expect(screen.getByTestId('self-hosted-banner')).not.toHaveTextContent(/No public market data/);
  });

  it('nothing loaded: says so, with the date the examples price on', async () => {
    fetchDefaultAsOfInfoMock.mockResolvedValue(info(null, '2025-01-15'));
    fetchLoadedPublicFeedsMock.mockResolvedValue([]);
    render(<SelfHostedBanner />);
    await waitFor(() => expect(screen.getByTestId('self-hosted-banner')).toHaveTextContent(`${SELF_HOSTED_BANNER_NO_DATA} Examples price on 2025-01-15.`));
  });
});
