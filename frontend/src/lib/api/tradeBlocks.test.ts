import { afterEach, describe, expect, it, vi } from 'vitest';

const verbs = vi.hoisted(() => ({
  get: vi.fn(async (_p: string, _o?: unknown) => ({ ok: true, data: {}, duration_ms: 1 })),
  post: vi.fn(async (_p: string, _b: unknown) => ({ ok: true, data: { run_id: 'r1' }, duration_ms: 1 })),
}));
vi.mock('./orchestrator', () => ({
  orchestratorGet: (p: string, o?: unknown) => verbs.get(p, o),
  orchestratorPost: (p: string, b: unknown) => verbs.post(p, b),
}));

import { blockFailures, blockSentence, blockState, cannotBuildProducts, buildBookBlocks, formatBytes, formatSeconds, getBookBlocks, hasBlockTiming, type BookBlockStatus } from './tradeBlocks';

afterEach(() => {
  vi.clearAllMocks();
});

const status = (over: Partial<BookBlockStatus>): BookBlockStatus => ({
  book_id: 'b',
  mode: 'store',
  trades: 10,
  current: 10,
  stale: 0,
  missing: 0,
  bytes: 1_234_567,
  schema_key: 'k',
  ...over,
});

describe('block status', () => {
  it('one word for the book', () => {
    expect(blockState(status({}))).toBe('current');
    expect(blockState(status({ current: 8, stale: 2 }))).toBe('stale');
    expect(blockState(status({ current: 7, stale: 2, missing: 1 }))).toBe('missing');
    expect(blockState(status({ trades: 0, current: 0 }))).toBe('empty');
  });

  it('a plain sentence', () => {
    expect(blockSentence(status({}))).toBe('10 of 10 trades have a current block (1.2 MB).');
    expect(blockSentence(status({ trades: 1200, current: 1000, stale: 150, missing: 50, bytes: 900 }))).toBe(
      '1,000 of 1,200 trades have a current block (900 B), 150 stale, 50 missing; the next run builds those and stores them.',
    );
    expect(blockSentence(status({ trades: 0, current: 0 }))).toBe('The book holds no trades.');
    expect(blockSentence(status({ trades: 12, current: 10, cannot_build: 2 }))).toBe(
      "10 of 12 trades have a current block (1.2 MB). 2 cannot be built on the last build's market (see the reasons per product).",
    );
  });

  it('cannot build: apart from missing, per product, and the build failures', () => {
    const s = status({ trades: 12, current: 10, cannot_build: 2, by_product: [{ product_kind: 'swaps_ir', cannot_build: 0 }, { product_kind: 'commodity_swaps', cannot_build: 2, reasons: [{ code: 'x', count: 2 }] }] });
    expect(blockState(s)).toBe('current');
    expect(cannotBuildProducts(s).map(p => p.product_kind)).toEqual(['commodity_swaps']);
    expect(cannotBuildProducts(null)).toEqual([]);
    expect(
      blockFailures({ failures: { cds: { a: { count: 1, message: 'm' } }, commodity_swaps: { pricing_as_of_mismatch: { trades: ['t1', 't2'] } } } }),
    ).toEqual([
      { product_kind: 'commodity_swaps', code: 'pricing_as_of_mismatch', count: 2, message: null },
      { product_kind: 'cds', code: 'a', count: 1, message: 'm' },
    ]);
    expect(blockFailures({ failures: null })).toEqual([]);
  });

  it('sizes and seconds', () => {
    expect(formatBytes(999)).toBe('999 B');
    expect(formatBytes(16_100_000)).toBe('16 MB');
    expect(formatBytes(2_500_000_000)).toBe('2.5 GB');
    expect(formatBytes(null)).toBe('—');
    expect(formatSeconds(0.042)).toBe('42 ms');
    expect(formatSeconds(2.1)).toBe('2.10 s');
    expect(formatSeconds(70)).toBe('70.0 s');
    expect(formatSeconds(undefined)).toBe('—');
  });

  it('shows the timing only when it has a figure', () => {
    expect(hasBlockTiming(null)).toBe(false);
    expect(hasBlockTiming({ mode: 'off' })).toBe(false);
    expect(hasBlockTiming({ from_store: 0 })).toBe(true);
  });
});

describe('client', () => {
  it('reads the status and queues a build', async () => {
    await getBookBlocks('b 1', { quiet: true });
    expect(verbs.get).toHaveBeenCalledWith('/v1/books/b%201/trade-blocks', { quiet: true });
    await getBookBlocks('b', { includeSubBooks: false });
    expect(verbs.get).toHaveBeenLastCalledWith('/v1/books/b/trade-blocks?include_sub_books=false', { includeSubBooks: false });
    await buildBookBlocks('b');
    expect(verbs.post).toHaveBeenCalledWith('/v1/books/b/trade-blocks:build', {});
    await buildBookBlocks('b', 'snap');
    expect(verbs.post).toHaveBeenLastCalledWith('/v1/books/b/trade-blocks:build', { market_snapshot_id: 'snap' });
  });
});
