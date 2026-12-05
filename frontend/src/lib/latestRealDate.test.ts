import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// Hoisted mock: the single orchestrator GET the module issues.
const { orchestratorGetMock } = vi.hoisted(() => ({ orchestratorGetMock: vi.fn() }));
vi.mock('./api/orchestrator', () => ({ orchestratorGet: orchestratorGetMock }));

import {
  fetchDefaultAsOfInfo,
  fetchLatestRealDate,
  fetchLoadedPublicFeeds,
  resolveDefaultAsOf,
  UST_OFFICIAL_PREFIX,
  clearLatestRealDateCache,
} from './latestRealDate';
import { atEachClock, expectedLocalDate } from '../test/clock';

type Cfg = { defaultAsOf?: string | null };
function setConfig(cfg: Cfg | undefined): void {
  const g = globalThis as unknown as { __QUANTRA_CONFIG__?: Cfg };
  if (cfg === undefined) delete g.__QUANTRA_CONFIG__;
  else g.__QUANTRA_CONFIG__ = cfg;
}

beforeEach(() => {
  setConfig(undefined);
  clearLatestRealDateCache();
});
afterEach(() => {
  vi.clearAllMocks();
  setConfig(undefined);
});

describe('latestRealDate.fetchLatestRealDate', () => {
  it('without a prefix: the default date from default-as-of, never latest-date', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { as_of: '2026-12-03', source: 'examples', market_data_date: '2026-12-03', examples_date: '2026-12-03', families: {} } });
    expect(await fetchLatestRealDate()).toBe('2026-12-03');
    expect(orchestratorGetMock).toHaveBeenCalledTimes(1);
    expect(orchestratorGetMock.mock.calls[0][0]).toBe('/v1/market-data/default-as-of');
    const info = await fetchDefaultAsOfInfo();
    expect(info?.market_data_date).toBe('2026-12-03');
    // Cached: one request for every caller.
    expect(orchestratorGetMock).toHaveBeenCalledTimes(1);
  });

  it('asks only the given prefix when one is passed', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: '2026-11-25' } });
    expect(await fetchLatestRealDate(UST_OFFICIAL_PREFIX)).toBe('2026-11-25');
    expect(orchestratorGetMock).toHaveBeenCalledTimes(1);
    expect(orchestratorGetMock.mock.calls[0][0]).toContain(encodeURIComponent(UST_OFFICIAL_PREFIX));
  });

  it('returns null when the backend has no default date (as_of: null)', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { as_of: null, source: null, market_data_date: null, examples_date: null } });
    expect(await fetchLatestRealDate()).toBeNull();
  });

  it('returns null on an error/unreachable endpoint', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: false, envelope: { code: 'network_error', error: 'x' } });
    expect(await fetchLatestRealDate()).toBeNull();
  });

  it('returns null on a malformed date', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { as_of: 'nope' } });
    expect(await fetchLatestRealDate()).toBeNull();
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: 'nope' } });
    expect(await fetchLatestRealDate(UST_OFFICIAL_PREFIX)).toBeNull();
  });
});

describe('latestRealDate.fetchLoadedPublicFeeds', () => {
  it('names only the feeds that have data (BoE off, no FRED key)', async () => {
    orchestratorGetMock.mockImplementation(async (path: string) => ({
      ok: true,
      data: { latest_date: /source=(TREASURY|ECB)$/.test(path) ? '2026-11-25' : null },
    }));
    expect(await fetchLoadedPublicFeeds()).toEqual(['US Treasury', 'ECB']);
  });

  it('includes the Bank of England when its feeds are on', async () => {
    orchestratorGetMock.mockImplementation(async (path: string) => ({
      ok: true,
      data: { latest_date: /source=(BOE|TREASURY)$/.test(path) ? '2026-11-25' : null },
    }));
    expect(await fetchLoadedPublicFeeds()).toEqual(['Bank of England', 'US Treasury']);
  });

  it('is empty when the endpoint is unreachable', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: false, envelope: { code: 'network_error', error: 'x' } });
    expect(await fetchLoadedPublicFeeds()).toEqual([]);
  });
});

describe('latestRealDate.resolveDefaultAsOf', () => {
  it('uses the backend default date before DEFAULT_AS_OF', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { as_of: '2026-12-03', source: 'examples', market_data_date: '2026-12-03', examples_date: '2026-12-03' } });
    setConfig({ defaultAsOf: '2025-01-15' });
    expect(await resolveDefaultAsOf()).toBe('2026-12-03');
  });

  it('no curve feed: the examples date the backend gives', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { as_of: '2025-01-15', source: 'examples', market_data_date: null, examples_date: '2025-01-15', families: {} } });
    setConfig({ defaultAsOf: '2024-06-03' });
    expect(await resolveDefaultAsOf()).toBe('2025-01-15');
  });

  it('falls back to DEFAULT_AS_OF when the backend has no date or the route is missing', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { as_of: null } });
    setConfig({ defaultAsOf: '2025-01-15' });
    expect(await resolveDefaultAsOf()).toBe('2025-01-15');
    clearLatestRealDateCache();
    orchestratorGetMock.mockResolvedValue({ ok: false, httpStatus: 404, envelope: { code: 'not_found', error: 'x' } });
    expect(await resolveDefaultAsOf()).toBe('2025-01-15');
  });

  it('falls back to today when there is neither a backend date nor a DEFAULT_AS_OF', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { as_of: null } });
    setConfig(undefined);
    await atEachClock(async iso => {
      clearLatestRealDateCache();
      expect(await resolveDefaultAsOf()).toBe(expectedLocalDate(iso));
    });
  });
});
