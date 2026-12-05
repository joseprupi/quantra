/**
 * The default pricing date and the public feeds that are loaded.
 *
 * `GET /v1/market-data/default-as-of` is the one source of the default As-Of:
 * the date the seeded examples are at (every example and the example books
 * price on it), else the latest day on which every loaded curve family
 * (US Treasury; Bank of England SONIA OIS when on) is complete. The backend
 * rolls the examples and the market-data curves to that date, so pricing
 * on it works on a fresh install. When the route answers `as_of: null`, or
 * errors / is missing (older backend), the portal falls back to
 * `DEFAULT_AS_OF`, else today. The portal no longer derives the default from
 * `latest-date` (its freshest day of any series is often a synthetic fixing
 * dated today, and one family alone can land on the other's holiday).
 *
 * `GET /v1/market-data/latest-date?prefix=…` / `?source=…` still tells which
 * feeds have data (`fetchLoadedPublicFeeds`).
 */

import { orchestratorGet } from './api/orchestrator';
import { getDefaultAsOf } from './runtimeConfig';
import { localIsoDate } from './time';

/** Canonical-id prefix for the Bank of England SONIA OIS series (opt-in feed). */
export const GBP_OIS_PREFIX = 'GBP.RATES.BOE.OIS.';

/** Canonical-id prefix for the US Treasury official par yields (on by default). */
export const UST_OFFICIAL_PREFIX = 'USD.RATES.UST.OFFICIAL.';

/** Public feeds by their `md.quote_points.source` tag, in display order. */
export const PUBLIC_FEEDS: ReadonlyArray<{ source: string; label: string }> = [
  { source: 'BOE', label: 'Bank of England' },
  { source: 'TREASURY', label: 'US Treasury' },
  { source: 'ECB', label: 'ECB' },
  { source: 'FRED', label: 'FRED' },
];

/** Matches a strict ISO calendar date `YYYY-MM-DD`. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `GET /v1/market-data/latest-date` response body. */
export interface LatestDateResponse {
  /** Freshest ingested business date, or `null` when there's no data yet. */
  latest_date: string | null;
  source?: string | null;
  prefix?: string | null;
}

function todayString(): string {
  return localIsoDate();
}

// One request serves every caller for a minute (the header picker, the
// banner and the As-Of default all ask on page load).
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<string | null> }>();

/** Forget cached answers (tests). */
export function clearLatestRealDateCache(): void {
  cache.clear();
  feedsCache = null;
  defaultCache = null;
}

/** `GET /v1/market-data/default-as-of`. */
export interface DefaultAsOfInfo {
  /** The default pricing date, or null when neither examples nor curve data exist. */
  as_of: string | null;
  source: 'examples' | 'market_data' | null;
  /** Latest day every loaded curve family is complete (null: no curve feed has data). */
  market_data_date: string | null;
  examples_date: string | null;
  families?: Record<string, string>;
}

let defaultCache: { at: number; value: Promise<DefaultAsOfInfo | null> } | null = null;

const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && ISO_DATE.test(v) ? v : null);

/** The default-date answer of the backend, or null when the route errors or is missing. Cached for a minute. */
export function fetchDefaultAsOfInfo(): Promise<DefaultAsOfInfo | null> {
  if (defaultCache && Date.now() - defaultCache.at < CACHE_MS) return defaultCache.value;
  const value = orchestratorGet<DefaultAsOfInfo>('/v1/market-data/default-as-of', { quiet: true }).then(res => {
    if (!res.ok || !res.data || typeof res.data !== 'object') return null;
    const d = res.data;
    return {
      as_of: isoOrNull(d.as_of),
      source: d.source === 'examples' || d.source === 'market_data' ? d.source : null,
      market_data_date: isoOrNull(d.market_data_date),
      examples_date: isoOrNull(d.examples_date),
      families: d.families ?? {},
    };
  }).catch(() => null);
  defaultCache = { at: Date.now(), value };
  return value;
}

/**
 * With a `prefix`: the freshest ingested date of that canonical-id family.
 * Without one: the default pricing date from `default-as-of` (see the module
 * comment). Returns `null` when there is none, the value is malformed, or the
 * endpoint errors / is unreachable; callers then fall back to the existing
 * default.
 */
export function fetchLatestRealDate(prefix?: string): Promise<string | null> {
  if (prefix === undefined) return fetchDefaultAsOfInfo().then(info => info?.as_of ?? null);
  const hit = cache.get(prefix);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = requestLatestRealDate({ prefix });
  cache.set(prefix, { at: Date.now(), value });
  return value;
}

async function requestLatestRealDate(filter: { prefix?: string; source?: string }): Promise<string | null> {
  const query = filter.prefix !== undefined
    ? `prefix=${encodeURIComponent(filter.prefix)}`
    : `source=${encodeURIComponent(filter.source ?? '')}`;
  const res = await orchestratorGet<LatestDateResponse>(`/v1/market-data/latest-date?${query}`);
  if (
    res.ok &&
    res.data &&
    typeof res.data.latest_date === 'string' &&
    ISO_DATE.test(res.data.latest_date)
  ) {
    return res.data.latest_date;
  }
  return null;
}

let feedsCache: { at: number; value: Promise<string[]> } | null = null;

/**
 * Labels of the public feeds that have any data on this install, in
 * `PUBLIC_FEEDS` order (for example `['US Treasury', 'ECB']` when the Bank of
 * England feeds are off and no FRED key is set). Empty when none has data or
 * the endpoint is unreachable.
 */
export function fetchLoadedPublicFeeds(): Promise<string[]> {
  if (feedsCache && Date.now() - feedsCache.at < CACHE_MS) return feedsCache.value;
  const value = Promise.all(
    PUBLIC_FEEDS.map(async f => ((await requestLatestRealDate({ source: f.source })) ? f.label : null)),
  ).then(labels => labels.filter((l): l is string => l !== null));
  feedsCache = { at: Date.now(), value };
  return value;
}

/**
 * Resolve the pricing As-Of default: the backend's default date
 * (`default-as-of`), otherwise the static default (`DEFAULT_AS_OF` runtime
 * override, else today).
 */
export async function resolveDefaultAsOf(): Promise<string> {
  const real = await fetchLatestRealDate();
  if (real) return real;
  return getDefaultAsOf() ?? todayString();
}
