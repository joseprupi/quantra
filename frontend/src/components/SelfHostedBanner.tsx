import { useEffect, useState } from 'react';
import { fetchLatestRealDate, fetchLoadedPublicFeeds } from '../lib/latestRealDate';

/*
 * Banner copy.
 *
 * Which public feeds run depends on the install (the Bank of England feeds are
 * opt-in, FRED needs a key), so the banner names only the feeds that have data:
 *   - public data ingested ⇒ the date the examples roll to + the loaded feeds;
 *   - none yet (fresh install, endpoint empty/unreachable) ⇒ an honest "no data
 *     ingested yet" copy that never claims prices exist before they do.
 */
export const SELF_HOSTED_BANNER_NO_DATA = 'No public market data loaded yet: the feeds load on start and then daily.';
/** Live copy: the latest date and only the feeds that actually have data. */
export const selfHostedBannerLive = (date: string, feeds: readonly string[] = []) =>
  feeds.length > 0
    ? `Public market data loaded up to ${date} from ${feeds.join(', ')} · series in the Quote Book`
    : `Public market data loaded up to ${date} · sources in the Quote Book`;

/**
 * A slim bar at the bottom of every page, saying
 * whether public market data has been loaded and up to which date.
 */
export default function SelfHostedBanner() {
  const [latest, setLatest] = useState<string | null>(null);
  const [feeds, setFeeds] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    void fetchLatestRealDate().then((date) => {
      if (!cancelled && date) setLatest(date);
    });
    void fetchLoadedPublicFeeds().then((loaded) => {
      if (!cancelled) setFeeds(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="self-hosted-banner"
      className="fixed bottom-0 left-0 right-0 z-[40] flex items-center justify-center gap-2 border-t border-line bg-surface-raised px-4 py-1.5 text-xs text-fg-muted"
    >
      <span aria-hidden="true" className={latest ? 'text-ok' : 'text-warn'}>
        &#9679;
      </span>
      <span>{latest ? selfHostedBannerLive(latest, feeds) : SELF_HOSTED_BANNER_NO_DATA}</span>
    </div>
  );
}
