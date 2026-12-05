/**
 * What the bottom data bar and the Home page say about the public market
 * data: from the loaded feeds (`fetchLoadedPublicFeeds`) and the backend's
 * default date (`fetchDefaultAsOfInfo`). "No data loaded" only when no feed
 * has any data; a feed without curve data (ECB, FRED) still counts as loaded.
 */
import type { DefaultAsOfInfo } from './latestRealDate';

export const NO_PUBLIC_DATA = 'No public market data loaded yet: the feeds load on start and then daily.';

export interface MarketDataStatus {
  /** Some public feed has data. */
  loaded: boolean;
  /** Bottom bar sentence. */
  bar: string;
  /** Home page sentence. */
  home: string;
}

export function marketDataStatus(info: DefaultAsOfInfo | null, feeds: readonly string[]): MarketDataStatus {
  const curveDate = info?.market_data_date ?? null;
  const asOf = info?.as_of ?? null;
  const from = feeds.length > 0 ? ` from ${feeds.join(', ')}` : '';
  if (curveDate) {
    const pricing = asOf && asOf !== curveDate ? `; examples price on ${asOf}` : '';
    return {
      loaded: true,
      bar: `Public market data loaded up to ${curveDate}${from}${pricing} · ${feeds.length > 0 ? 'series' : 'sources'} in the Quote Book`,
      home: `Public market data is loaded up to ${curveDate}${from}${pricing}; the feeds update daily.`,
    };
  }
  if (feeds.length > 0) {
    const pricing = asOf ? `: pricing defaults to ${asOf}, the date of the examples` : '';
    return {
      loaded: true,
      bar: `Public market data loaded${from}; no curve data (US Treasury) yet${pricing} · series in the Quote Book`,
      home: `Public market data is loaded${from}, but no curve data (US Treasury) yet${pricing}; the feeds update daily.`,
    };
  }
  const pricing = asOf ? ` Examples price on ${asOf}.` : '';
  return { loaded: false, bar: `${NO_PUBLIC_DATA}${pricing}`, home: `No public market data is loaded yet: the feeds load on start and then daily.${pricing}` };
}
