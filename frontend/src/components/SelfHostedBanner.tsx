import { useEffect, useState } from 'react';
import { fetchDefaultAsOfInfo, fetchLoadedPublicFeeds, type DefaultAsOfInfo } from '../lib/latestRealDate';
import { marketDataStatus, NO_PUBLIC_DATA } from '../lib/marketDataStatus';

/*
 * Banner copy.
 *
 * Which public feeds run depends on the install (the Bank of England feeds are
 * opt-in, FRED needs a key), so the banner names only the feeds that have data
 * and the date curve data is complete up to (`default-as-of`). "No data" only
 * when no feed has any data (see `marketDataStatus`).
 */
export const SELF_HOSTED_BANNER_NO_DATA = NO_PUBLIC_DATA;

/**
 * A slim bar at the bottom of every page, saying
 * whether public market data has been loaded and up to which date.
 */
export default function SelfHostedBanner() {
  const [info, setInfo] = useState<DefaultAsOfInfo | null>(null);
  const [feeds, setFeeds] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    void fetchDefaultAsOfInfo().then((d) => {
      if (!cancelled) setInfo(d);
    });
    void fetchLoadedPublicFeeds().then((loaded) => {
      if (!cancelled) setFeeds(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const status = marketDataStatus(info, feeds);
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="self-hosted-banner"
      className="fixed bottom-0 left-0 right-0 z-[40] flex items-center justify-center gap-2 border-t border-line bg-surface-raised px-4 py-1.5 text-xs text-fg-muted"
    >
      <span aria-hidden="true" className={status.loaded ? 'text-ok' : 'text-warn'}>
        &#9679;
      </span>
      <span>{status.bar}</span>
    </div>
  );
}
