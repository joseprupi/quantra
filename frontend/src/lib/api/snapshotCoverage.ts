/**
 * Whether a frozen market snapshot holds every market object a book's
 * positions read (a run on a snapshot that misses some refuses those trades
 * with `snapshot_missing_item`).
 *
 *   GET  /v1/market-snapshots?covers_book_id={book}                           frozen snapshots that fully cover the book (and its sub-books)
 *   GET  /v1/market-snapshots/{id}/coverage?book_id={book}&include_sub_books=  {positions, covered, complete, missing_items[]}
 *   POST /v1/market-snapshots {name, as_of, scope: "all"}                      build (and freeze) a snapshot of every object
 *   POST /v1/runs … config.allow_partial: true                                 value on an incomplete snapshot (else 422 snapshot_incomplete)
 *   POST /v1/pnl-reports … allow_partial: true                                 the same for the two runs a snapshots report queues
 */
import { orchestratorGet } from './orchestrator';
import { toApiError } from './apiError';
import type { components } from './_generated/orchestrator';
import { MARKET_SNAPSHOTS_PATH, marketSnapshots, type MarketSnapshotResponse, type Page } from './portfolio';
import type { OrchestratorResult } from './types';

export type SnapshotCoverage = components['schemas']['SnapshotCoverage'];
export type MissingItem = components['schemas']['CoverageMissingItem'];

export function getSnapshotCoverage(snapshotId: string, bookId: string, includeSubBooks = true): Promise<OrchestratorResult<SnapshotCoverage>> {
  const p = new URLSearchParams({ book_id: bookId });
  if (!includeSubBooks) p.set('include_sub_books', 'false');
  return orchestratorGet<SnapshotCoverage>(`${MARKET_SNAPSHOTS_PATH}/${encodeURIComponent(snapshotId)}/coverage?${p.toString()}`, { quiet: true });
}

/** Ids of the frozen snapshots that cover the book (with its sub-books). */
export async function coveringSnapshotIds(bookId: string): Promise<OrchestratorResult<Set<string>>> {
  const ids = new Set<string>();
  let last: OrchestratorResult<Page<MarketSnapshotResponse>> | null = null;
  for (let offset = 0; offset < 2_000; offset += 200) {
    last = await orchestratorGet<Page<MarketSnapshotResponse>>(`${MARKET_SNAPSHOTS_PATH}?covers_book_id=${encodeURIComponent(bookId)}&limit=200&offset=${offset}`, { quiet: true });
    if (!last.ok) return last;
    for (const s of last.data.items ?? []) if (s.status === 'frozen') ids.add(s.id);
    if (!last.data.page?.has_more) break;
  }
  return { ok: true, data: ids, duration_ms: last && last.ok ? last.duration_ms : 0 };
}

/** Build and freeze a snapshot of every market object at `asOf` (scope all). */
export function buildSnapshotForBook(bookName: string, asOf: string): Promise<OrchestratorResult<MarketSnapshotResponse>> {
  return marketSnapshots.create({ name: `${bookName} · ${asOf} · ${new Date().toISOString().slice(11, 19)}`, as_of: asOf, scope: 'all' });
}

const n = (v: number) => v.toLocaleString('en-US');

function missingNames(items: MissingItem[], max = 3): string {
  const names = items
    .slice(0, max)
    .map(i => `${i.name || i.id.slice(0, 8)} (${i.kind.replace(/_/g, ' ')}, ${n(i.positions)})`)
    .join(', ');
  return `${names}${items.length > max ? `, and ${n(items.length - max)} more` : ''}`;
}

/** "covers all 1,000 positions" / "misses 2 market objects referenced by 350 positions: …". */
export function coverageSentence(c: Pick<SnapshotCoverage, 'positions' | 'covered' | 'complete' | 'missing_items'>): string {
  if (c.complete) return `Covers all ${n(c.positions)} ${c.positions === 1 ? 'position' : 'positions'}.`;
  const items = c.missing_items ?? [];
  const affected = c.positions - c.covered;
  return `Misses ${n(items.length)} market ${items.length === 1 ? 'object' : 'objects'} referenced by ${n(affected)} ${affected === 1 ? 'position' : 'positions'}: ${missingNames(items)}.`;
}

/** The typed 422 `snapshot_incomplete` of `POST /v1/runs`, `:value` and a snapshots P&L report. */
export interface SnapshotIncomplete {
  snapshotId: string | null;
  /** Positions that read a missing object (and would be refused). */
  affectedPositions: number;
  positions: number;
  missingCount: number;
  hint: string | null;
  missing: MissingItem[];
  message: string;
}

/** The refusal's content, or null when the error is something else. */
export function parseSnapshotIncomplete(error: unknown): SnapshotIncomplete | null {
  if (!error) return null;
  const err = toApiError(error);
  if (err.code !== 'snapshot_incomplete') return null;
  const [head, ...rest] = err.details;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const missing = rest
    .filter(d => typeof d.kind === 'string' && typeof d.id === 'string')
    .map(d => ({ kind: String(d.kind), id: String(d.id), name: typeof d.name === 'string' ? d.name : null, positions: num(d.positions) }));
  return {
    snapshotId: typeof head?.market_snapshot_id === 'string' ? head.market_snapshot_id : null,
    affectedPositions: num(head?.affected_positions),
    positions: num(head?.positions),
    missingCount: num(head?.missing_count) || missing.length,
    hint: typeof head?.hint === 'string' ? head.hint : null,
    missing,
    message: err.message,
  };
}

/** "Misses 2 market objects read by 350 of 1,000 positions." */
export function incompleteSentence(s: SnapshotIncomplete): string {
  return `The snapshot misses ${n(s.missingCount)} market ${s.missingCount === 1 ? 'object' : 'objects'} the book's trades read: ${n(s.affectedPositions)} of ${n(s.positions)} ${s.positions === 1 ? 'position' : 'positions'} would be refused.`;
}
