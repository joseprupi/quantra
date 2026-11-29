/**
 * Stored trade blocks: the prepared, per-trade part of an engine request,
 * kept in the database so a run (valuation, P&L pass, sensitivity) assembles
 * its requests from them instead of building every trade again.
 *
 *   GET  /v1/books/{id}/trade-blocks          status of the book and its sub-books
 *   POST /v1/books/{id}/trade-blocks:build    202 {run_id, status, market_snapshot_id}: a `block_build` run
 *                                             on a snapshot's market context (default: the latest frozen one)
 *
 * A run's timing carries `blocks` (how many came from the store, were built
 * in the run, were written back; trades loaded; read and assembly seconds).
 */
import { orchestratorGet, orchestratorPost } from './orchestrator';
import type { OrchestratorResult } from './types';
import type { components } from './_generated/orchestrator';

type Schemas = components['schemas'];

/** `GET /v1/books/{id}/trade-blocks`: trades, current / stale / missing, bytes, schema key, last built, per product. */
export type BookBlockStatus = Schemas['TradeBlockStatus'];
export type BlockProductStatus = Schemas['TradeBlockProduct'];
export type BlockBuildResponse = Schemas['TradeBlockBuildResponse'];
/** Why trades of a product could not be built (`by_product[].reasons`). */
export type BlockReason = Schemas['TradeBlockReason'];
/** `timing.blocks` of a run (absent: the run did not use stored blocks). */
export type BlockTiming = Schemas['BlockTiming'];

export type BlockState = 'current' | 'stale' | 'missing' | 'empty';

export const BLOCKS_PURPOSE = 'Prepared trade data that makes runs and sensitivities faster.';

const blocksPath = (bookId: string) => `/v1/books/${encodeURIComponent(bookId)}/trade-blocks`;

export function getBookBlocks(bookId: string, opts?: { quiet?: boolean; includeSubBooks?: boolean }): Promise<OrchestratorResult<BookBlockStatus>> {
  const q = opts?.includeSubBooks === false ? '?include_sub_books=false' : '';
  return orchestratorGet<BookBlockStatus>(`${blocksPath(bookId)}${q}`, opts);
}

/** Queue a `block_build` run (on the snapshot given, else the latest frozen one); the answer carries its id. */
export function buildBookBlocks(bookId: string, marketSnapshotId?: string | null): Promise<OrchestratorResult<BlockBuildResponse>> {
  return orchestratorPost<BlockBuildResponse>(`${blocksPath(bookId)}:build`, marketSnapshotId ? { market_snapshot_id: marketSnapshotId } : {});
}

/**
 * One word for the whole book: empty (no trades), missing (any trade without a
 * block), stale, else current. Trades the last block build could not build
 * (`cannot_build`) are counted apart from missing and do not change the word:
 * a build would not fix them.
 */
export function blockState(s: Pick<BookBlockStatus, 'trades' | 'stale' | 'missing'>): BlockState {
  if (!s.trades) return 'empty';
  if (s.missing > 0) return 'missing';
  if (s.stale > 0) return 'stale';
  return 'current';
}

export const BLOCK_STATE_LABEL: Record<BlockState, string> = {
  current: 'Current',
  stale: 'Stale',
  missing: 'Missing',
  empty: 'No trades',
};

/** "1.2 MB", "834 kB", "120 B". */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = bytes / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i += 1;
  }
  return `${v.toLocaleString('en-US', { maximumFractionDigits: v < 10 ? 1 : 0 })} ${units[i]}`;
}

/** The plain sentence under the status: what is stored and what the next run does. */
export function blockSentence(s: BookBlockStatus): string {
  if (!s.trades) return 'The book holds no trades.';
  const n = (v: number) => v.toLocaleString('en-US');
  const parts = [`${n(s.current)} of ${n(s.trades)} trades have a current block (${formatBytes(s.bytes)})`];
  if (s.stale) parts.push(`${n(s.stale)} stale`);
  if (s.missing) parts.push(`${n(s.missing)} missing`);
  const tail = s.stale || s.missing ? '; the next run builds those and stores them' : '';
  const cannot = s.cannot_build ? ` ${n(s.cannot_build)} cannot be built on the last build's market (see the reasons per product).` : '';
  return `${parts.join(', ')}${tail}.${cannot}`;
}

/** Products with trades the last block build could not build, with the reasons. */
export function cannotBuildProducts(s: BookBlockStatus | null | undefined): BlockProductStatus[] {
  return (s?.by_product ?? []).filter(p => (p.cannot_build ?? 0) > 0);
}

/** `timing.blocks.failures` of a block_build run flattened: product, code, count, message (largest first). */
export function blockFailures(b: BlockTiming | null | undefined): Array<{ product_kind: string; code: string; count: number; message: string | null }> {
  const out: Array<{ product_kind: string; code: string; count: number; message: string | null }> = [];
  for (const [product_kind, codes] of Object.entries(b?.failures ?? {})) {
    for (const [code, raw] of Object.entries(codes ?? {})) {
      const v = (raw ?? {}) as { count?: unknown; message?: unknown; trades?: unknown };
      const count = typeof v.count === 'number' ? v.count : Array.isArray(v.trades) ? v.trades.length : 0;
      out.push({ product_kind, code, count, message: typeof v.message === 'string' ? v.message : null });
    }
  }
  return out.sort((a, b) => b.count - a.count || a.product_kind.localeCompare(b.product_kind));
}

/** True when the timing has any block figure (else nothing is shown). */
export function hasBlockTiming(b: BlockTiming | null | undefined): b is BlockTiming {
  if (!b || typeof b !== 'object') return false;
  return (['from_store', 'built', 'written', 'trades_loaded', 'read_s', 'assembly_s'] as const).some(k => typeof b[k] === 'number');
}

/** "1.23 s", "45 ms". */
export function formatSeconds(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return '—';
  if (s < 1) return `${Math.round(s * 1000)} ms`;
  return `${s.toFixed(s < 10 ? 2 : 1)} s`;
}
