// The runs client: query strings, config defaults left to the server, and
// the figures the pages derive (progress, wall time, trades per second).
import { afterEach, describe, expect, it, vi } from 'vitest';

const verbs = vi.hoisted(() => ({
  get: vi.fn(async (_p: string, _o?: unknown) => ({ ok: true, data: {}, duration_ms: 1 })),
  post: vi.fn(async (_p: string, _b: unknown) => ({ ok: true, data: { id: 'r1' }, duration_ms: 1 })),
  download: vi.fn(async (_p: string, _f: string) => ({ ok: true, data: undefined, duration_ms: 1 })),
}));
vi.mock('./orchestrator', () => ({
  orchestratorGet: (p: string, o?: unknown) => verbs.get(p, o),
  orchestratorPost: (p: string, b: unknown) => verbs.post(p, b),
  orchestratorDownload: (p: string, f: string) => verbs.download(p, f),
}));

import {
  compactConfig,
  concurrencySentence,
  createRun,
  downloadRunCsv,
  formatDuration,
  isActive,
  listRunResults,
  listRuns,
  npvByCurrencyLines,
  overallProgress,
  progressFraction,
  RESULT_STATUSES,
  resultStatusLabel,
  runnerCount,
  tradesPerSecond,
  unpricedCount,
  valueBook,
  wallMs,
  type RunResponse,
} from './runs';

afterEach(() => {
  vi.clearAllMocks();
});

const run = (over: Partial<RunResponse> = {}): RunResponse => ({
  id: 'r1',
  kind: 'valuation',
  book_id: 'b1',
  market_snapshot_id: 's1',
  as_of: '2026-11-19',
  config: {},
  status: 'running',
  progress: { total: 1000, done: 250, priced: 238, refused: 10, failed: 0, timed_out: 2 },
  timing: { started_at: '2026-11-20T10:00:00Z' },
  created_at: '2026-11-20T10:00:00Z',
  updated_at: '2026-11-20T10:00:00Z',
  ...over,
});

describe('runs client', () => {
  it('sends only the options that differ from the server defaults', async () => {
    expect(compactConfig({ include_sub_books: true, batch_size: 250, include_flows: false, max_concurrency: null })).toBeUndefined();
    expect(compactConfig({ include_sub_books: false, batch_size: 500, include_flows: true, max_concurrency: 4, products: ['swaps_ir'] })).toEqual({
      include_sub_books: false,
      batch_size: 500,
      include_flows: true,
      max_concurrency: 4,
      products: ['swaps_ir'],
    });
    await createRun({ book_id: 'b1', market_snapshot_id: 's1', config: { batch_size: 250 } });
    expect(verbs.post).toHaveBeenCalledWith('/v1/runs', { book_id: 'b1', market_snapshot_id: 's1' });
    await valueBook('b 1', { config: { include_flows: true } });
    expect(verbs.post).toHaveBeenLastCalledWith('/v1/books/b%201:value', { config: { include_flows: true } });
  });

  it('builds the list and results query strings', async () => {
    await listRuns({ bookId: 'b1', status: 'done', dateFrom: '2026-11-01', limit: 50, offset: 100 });
    expect(verbs.get.mock.calls[0][0]).toBe('/v1/runs?limit=50&offset=100&book_id=b1&status=done&date_from=2026-11-01');
    await listRunResults('r1', { status: 'refused', productKind: 'cds', bookId: 'sub', q: ' fixing ', sort: '-npv', limit: 200, offset: 0 });
    expect(verbs.get.mock.calls[1][0]).toBe('/v1/runs/r1/results?limit=200&offset=0&status=refused&product_kind=cds&book_id=sub&q=fixing&sort=-npv');
  });

  it('downloads the CSV export through the authenticated verb', async () => {
    await downloadRunCsv('abcdef1234');
    expect(verbs.download).toHaveBeenCalledWith('/v1/runs/abcdef1234/export.csv', 'run-abcdef12.csv');
  });

  it('derives progress, wall time and trades per second', () => {
    expect(isActive('queued')).toBe(true);
    expect(isActive('done')).toBe(false);
    expect(progressFraction({ total: 0, done: 0, priced: 0, refused: 0, failed: 0, timed_out: 0 })).toBe(0);
    expect(progressFraction(run().progress)).toBe(0.25);
    // A sensitivity run: the base is done but 40 scenarios are still being valued.
    const sens = { total: 1000, done: 1000, priced: 950, refused: 50, failed: 0, timed_out: 0, scenarios: 40, scenario_total: 40000, scenario_done: 10000, overall_total: 41000, overall_done: 11000 };
    expect(progressFraction(sens)).toBeCloseTo(11000 / 41000);
    expect(overallProgress(sens)).toEqual({ done: 11000, total: 41000, scenarios: 40 });
    // An older backend without the overall counts: the base counts.
    expect(overallProgress({ total: 10, done: 5 })).toEqual({ done: 5, total: 10, scenarios: 0 });
    const now = Date.parse('2026-11-20T10:00:05Z');
    expect(wallMs(run(), now)).toBe(5000);
    expect(tradesPerSecond(run(), now)).toBe(50);
    expect(wallMs(run({ timing: { wall_ms: 1234 } }))).toBe(1234);
    expect(tradesPerSecond(run({ timing: { wall_ms: 1000, trades_per_s: 777 } }))).toBe(777);
    expect(wallMs(run({ timing: {} }))).toBeNull();
    expect(formatDuration(450)).toBe('450 ms');
    expect(formatDuration(12_340)).toBe('12.3 s');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
    expect(npvByCurrencyLines({ EUR: 10, USD: -500 }).map(l => l.currency)).toEqual(['USD', 'EUR']);
  });

  it('counts timed-out results with the unpriced ones and words them', () => {
    expect(unpricedCount(run().progress)).toBe(12);
    expect(unpricedCount({ refused: 1 })).toBe(1);
    expect(unpricedCount(undefined)).toBe(0);
    expect(RESULT_STATUSES).toContain('timed_out');
    expect(resultStatusLabel('timed_out')).toBe('Timed out');
    expect(resultStatusLabel('priced')).toBe('Valued');
  });

  it('describes the engine requests in flight the runner chose', () => {
    expect(concurrencySentence({ adaptive: true, initial: 8, final: 9, max: 10, min: 2 })).toBe('started 8, settled 9');
    expect(concurrencySentence({ adaptive: false, initial: 8, final: 8 })).toBe('fixed at 8');
    expect(concurrencySentence({ adaptive: true })).toBeNull();
    expect(concurrencySentence(null)).toBeNull();
    expect(runnerCount({ runners: ['a', 'b'] })).toBe(2);
    expect(runnerCount({ runners: [] })).toBeNull();
    expect(runnerCount({})).toBeNull();
  });
});
