import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// Hoisted mock: the single orchestrator GET the module issues.
const { orchestratorGetMock } = vi.hoisted(() => ({ orchestratorGetMock: vi.fn() }));
vi.mock('./api/orchestrator', () => ({ orchestratorGet: orchestratorGetMock }));

import {
  fetchLatestRealDate,
  fetchLoadedPublicFeeds,
  resolveDefaultAsOf,
  GBP_OIS_PREFIX,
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
  it('asks the BoE SONIA OIS prefix first and returns its date when loaded', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: '2026-07-14' } });
    const date = await fetchLatestRealDate();
    expect(date).toBe('2026-07-14');
    // Wiring: it hits the latest-date endpoint with the real GBP OIS prefix.
    const path = orchestratorGetMock.mock.calls[0][0] as string;
    expect(path).toContain('/v1/market-data/latest-date');
    expect(path).toContain(encodeURIComponent(GBP_OIS_PREFIX));
    // BoE data present: the Treasury prefix is not asked.
    expect(orchestratorGetMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the US Treasury official date when no BoE data is loaded (BoE switch off)', async () => {
    orchestratorGetMock.mockImplementation(async (path: string) =>
      path.includes(encodeURIComponent(GBP_OIS_PREFIX))
        ? { ok: true, data: { latest_date: null } }
        : { ok: true, data: { latest_date: '2026-11-25' } },
    );
    expect(await fetchLatestRealDate()).toBe('2026-11-25');
    const paths = orchestratorGetMock.mock.calls.map(c => c[0] as string);
    expect(paths[0]).toContain(encodeURIComponent(GBP_OIS_PREFIX));
    expect(paths[1]).toContain(encodeURIComponent(UST_OFFICIAL_PREFIX));
  });

  it('asks only the given prefix when one is passed', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: '2026-11-25' } });
    expect(await fetchLatestRealDate(UST_OFFICIAL_PREFIX)).toBe('2026-11-25');
    expect(orchestratorGetMock).toHaveBeenCalledTimes(1);
    expect(orchestratorGetMock.mock.calls[0][0]).toContain(encodeURIComponent(UST_OFFICIAL_PREFIX));
  });

  it('returns null when the endpoint reports no data yet (latest_date: null)', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: null } });
    expect(await fetchLatestRealDate()).toBeNull();
  });

  it('returns null on an error/unreachable endpoint', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: false, envelope: { code: 'network_error', error: 'x' } });
    expect(await fetchLatestRealDate()).toBeNull();
  });

  it('returns null on a malformed date', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: 'nope' } });
    expect(await fetchLatestRealDate()).toBeNull();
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
  it('defaults As-Of to the latest real date when available', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: '2026-07-14' } });
    setConfig({ defaultAsOf: '2025-01-15' });
    expect(await resolveDefaultAsOf()).toBe('2026-07-14');
  });

  it('uses the US Treasury date when there is no BoE data, before DEFAULT_AS_OF', async () => {
    orchestratorGetMock.mockImplementation(async (path: string) => ({
      ok: true,
      data: { latest_date: path.includes(encodeURIComponent(UST_OFFICIAL_PREFIX)) ? '2026-11-25' : null },
    }));
    setConfig({ defaultAsOf: '2025-01-15' });
    expect(await resolveDefaultAsOf()).toBe('2026-11-25');
  });

  it('falls back to DEFAULT_AS_OF when there is no real date (latest_date: null)', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: null } });
    setConfig({ defaultAsOf: '2025-01-15' });
    expect(await resolveDefaultAsOf()).toBe('2025-01-15');
  });

  it('falls back to today when there is neither a real date nor a DEFAULT_AS_OF', async () => {
    orchestratorGetMock.mockResolvedValue({ ok: true, data: { latest_date: null } });
    setConfig(undefined);
    await atEachClock(async iso => {
      clearLatestRealDateCache();
      expect(await resolveDefaultAsOf()).toBe(expectedLocalDate(iso));
    });
  });
});
