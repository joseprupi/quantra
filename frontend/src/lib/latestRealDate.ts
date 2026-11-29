/**
 * Latest real (public) market-data date and the public feeds that are loaded.
 *
 * A fresh install loads public data on start and then daily. Which feeds run
 * depends on the deployment: the US Treasury and ECB feeds are on by default,
 * FRED needs an API key, and the Bank of England feeds are opt-in. The seeded
 * example curves roll their `reference_date` to the latest date of the first
 * feed that has data, in this order (the backend's own order for rolling the
 * examples):
 *
 *   1. Bank of England SONIA OIS (`GBP.RATES.BOE.OIS.`), when loaded;
 *   2. US Treasury official par yields (`USD.RATES.UST.OFFICIAL.`);
 *   3. none: the portal falls back to `DEFAULT_AS_OF`, else today.
 *
 * QuantLib couples the pricing As-Of to the curve's `reference_date`, so the
 * portal's default As-Of follows the same order.
 *
 * `GET /v1/market-data/latest-date?prefix=…` (or `?source=…`) returns the
 * freshest ingested date, or `latest_date: null` (HTTP 200) when nothing has
 * been ingested. Every helper here degrades to the existing default when the
 * endpoint is empty, errors, or is unreachable.
 */

import { orchestratorGet } from './api/orchestrator';
import { getDefaultAsOf } from './runtimeConfig';
import { localIsoDate } from './time';

/** Canonical-id prefix for the Bank of England SONIA OIS series (opt-in feed). */
export const GBP_OIS_PREFIX = 'GBP.RATES.BOE.OIS.';

/** Canonical-id prefix for the US Treasury official par yields (on by default). */
export const UST_OFFICIAL_PREFIX = 'USD.RATES.UST.OFFICIAL.';

/** The order the backend uses to pick the date the examples roll to. */
export const EXAMPLE_DATE_PREFIXES: readonly string[] = [GBP_OIS_PREFIX, UST_OFFICIAL_PREFIX];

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
}

/**
 * The freshest ingested real-data business date. With a `prefix`, for that
 * canonical-id family only. Without one, the date the seeded examples roll to:
 * the first of `EXAMPLE_DATE_PREFIXES` that has data (Bank of England SONIA
 * OIS, else US Treasury official). Returns `null` when nothing has data, the
 * value is malformed, or the endpoint errors / is unreachable; callers then
 * fall back to the existing default.
 */
export function fetchLatestRealDate(prefix?: string): Promise<string | null> {
  const key = prefix ?? '*examples*';
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = prefix !== undefined ? requestLatestRealDate({ prefix }) : requestExampleDate();
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function requestExampleDate(): Promise<string | null> {
  for (const prefix of EXAMPLE_DATE_PREFIXES) {
    const date = await requestLatestRealDate({ prefix });
    if (date) return date;
  }
  return null;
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
 * Resolve the pricing As-Of default: the date the examples roll to (Bank of
 * England SONIA OIS, else US Treasury official), otherwise the static default
 * (`DEFAULT_AS_OF` runtime override, else today).
 */
export async function resolveDefaultAsOf(): Promise<string> {
  const real = await fetchLatestRealDate();
  if (real) return real;
  return getDefaultAsOf() ?? todayString();
}
