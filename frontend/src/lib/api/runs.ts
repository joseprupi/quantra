/**
 * Valuation runs: a run prices every position of a book (and of the books
 * below it) on one frozen market snapshot and stores one result per position.
 *
 *   POST /v1/runs                        queue {book_id, market_snapshot_id, config?} → 202
 *   POST /v1/books/{id}:value            the same on the latest frozen snapshot
 *   GET  /v1/runs                        newest first (book_id, status, market_snapshot_id, date_from/to)
 *   GET  /v1/runs/{id}                   one run with its progress (poll while it runs)
 *   GET  /v1/runs/{id}/results           paged results (status, product_kind, book_id, q, sort), totals by status
 *   GET  /v1/runs/{id}/summary           NPV by currency / product / sub-book, counts, errors by code
 *   GET  /v1/runs/{id}/export.csv        every result
 *   POST /v1/runs/{id}:cancel            stop a queued or running run
 *   POST /v1/runs/{id}:rerun-failed      a new run over the refused, failed and timed-out positions
 *
 * The shapes are the generated orchestrator schemas.
 */
import { orchestratorDownload, orchestratorGet, orchestratorPost } from './orchestrator';
import type { components } from './_generated/orchestrator';
import type { OrchestratorResult } from './types';

export const RUNS_PATH = '/v1/runs';

export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
/** `timed_out`: the engine request ran past the run's engine deadline (not split, not re-sent). */
export type ResultStatus = 'priced' | 'refused' | 'failed' | 'timed_out';

export const RUN_STATUSES: RunStatus[] = ['queued', 'running', 'done', 'failed', 'cancelled'];
export const RESULT_STATUSES: ResultStatus[] = ['priced', 'refused', 'failed', 'timed_out'];
/** The statuses a result has no value in (what `:rerun-failed` re-prices). */
export const UNPRICED_STATUSES: ResultStatus[] = ['refused', 'failed', 'timed_out'];

export const RESULT_STATUS_LABEL: Record<ResultStatus, string> = { priced: 'Valued', refused: 'Not valued', failed: 'Failed', timed_out: 'Timed out' };

export function resultStatusLabel(status: ResultStatus | string): string {
  return RESULT_STATUS_LABEL[status as ResultStatus] ?? status;
}

/** Sort keys of `GET /v1/runs/{id}/results` (default: the position order). */
export const RESULT_SORT_KEYS = ['seq', 'npv', 'position_npv', 'npv_reporting', 'trade_name', 'name', 'product_kind', 'status', 'currency', 'quantity', 'book'] as const;
export type ResultSortKey = (typeof RESULT_SORT_KEYS)[number];

export const DEFAULT_BATCH_SIZE = 250;
export const MAX_BATCH_SIZE = 5000;
export const MAX_CONCURRENCY = 64;

type Schemas = components['schemas'];

export type RunConfig = Schemas['RunConfig'];
/**
 * Positions valued once (the base valuation) are always present; the
 * `scenario_*` / `overall_*` counts cover the scenario passes of a
 * sensitivity run (absent on older backends).
 */
export type RunProgress = Required<Pick<Schemas['RunProgress'], 'total' | 'done' | 'priced' | 'refused' | 'failed' | 'timed_out'>> &
  Pick<Schemas['RunProgress'], 'scenarios' | 'scenario_total' | 'scenario_done' | 'overall_total' | 'overall_done'>;
export type ProductTiming = Schemas['ProductTiming'];
export type RunConcurrency = Schemas['RunConcurrency'];
export type ConcurrencyAdjustment = Schemas['ConcurrencyAdjustment'];
/** Timing; `blocks` = the stored-blocks figures (absent when the run did not use stored blocks). */
export type RunTiming = Schemas['RunTiming'];

/**
 * `valuation`, `pnl_roll` (a pass of a P&L report), `sensitivity` (curve
 * bumps of a book), `block_build` (stores the trade blocks of a book).
 */
export type RunKind = NonNullable<Schemas['RunResponse']['kind']>;

export type RunResponse = Omit<Schemas['RunResponse'], 'progress' | 'timing' | 'error'> & {
  progress: RunProgress;
  timing: RunTiming;
  error?: { code?: string; message?: string; [key: string]: unknown } | null;
};

export type ResultError = Schemas['ResultError'];
export type RunResult = Schemas['RunResult'];
export type ResultTotals = Required<Schemas['ResultTotals']>;
export type RunResultPage = Schemas['RunResultPage'];
export type SummaryBucket = Schemas['SummaryBucket'];
export type ErrorBucket = Schemas['ErrorBucket'];
export type RunSummary = Schemas['RunSummary'];
export type RunPage = Omit<Schemas['RunPage'], 'items'> & { items?: RunResponse[] };

export interface RunListQuery {
  bookId?: string;
  /** Absent: the API's default (valuation runs only); `all`: every kind. */
  kind?: RunKind | 'all';
  status?: RunStatus;
  marketSnapshotId?: string;
  dateFrom?: string;
  dateTo?: string;
  limit: number;
  offset: number;
}

export interface RunResultQuery {
  status?: ResultStatus;
  productKind?: string;
  bookId?: string;
  q?: string;
  /** `npv`, `-npv`… (see RESULT_SORT_KEYS). */
  sort?: string;
  limit: number;
  offset: number;
}

const runPath = (id: string) => `${RUNS_PATH}/${encodeURIComponent(id)}`;

/** Leave out the defaults so the server's settings apply. */
export function compactConfig(config: RunConfig | undefined): RunConfig | undefined {
  if (!config) return undefined;
  const out: RunConfig = {};
  if (config.include_sub_books === false) out.include_sub_books = false;
  if (config.batch_size !== undefined && config.batch_size !== DEFAULT_BATCH_SIZE) out.batch_size = config.batch_size;
  if (config.max_concurrency !== undefined && config.max_concurrency !== null) out.max_concurrency = config.max_concurrency;
  if (config.include_flows) out.include_flows = true;
  if (config.products && config.products.length) out.products = config.products;
  if (config.allow_partial) out.allow_partial = true;
  return Object.keys(out).length ? out : undefined;
}

export function createRun(body: { book_id: string; market_snapshot_id: string; config?: RunConfig }): Promise<OrchestratorResult<RunResponse>> {
  const config = compactConfig(body.config);
  return orchestratorPost<RunResponse>(RUNS_PATH, { book_id: body.book_id, market_snapshot_id: body.market_snapshot_id, ...(config ? { config } : {}) });
}

/** `POST /v1/books/{id}:value`: a run on the latest frozen snapshot (or the one named). */
export function valueBook(bookId: string, body: { market_snapshot_id?: string; config?: RunConfig } = {}): Promise<OrchestratorResult<RunResponse>> {
  const config = compactConfig(body.config);
  return orchestratorPost<RunResponse>(`/v1/books/${encodeURIComponent(bookId)}:value`, {
    ...(body.market_snapshot_id ? { market_snapshot_id: body.market_snapshot_id } : {}),
    ...(config ? { config } : {}),
  });
}

export function listRuns(query: RunListQuery): Promise<OrchestratorResult<RunPage>> {
  const p = new URLSearchParams({ limit: String(query.limit), offset: String(query.offset) });
  if (query.bookId) p.set('book_id', query.bookId);
  if (query.kind) p.set('kind', query.kind);
  if (query.status) p.set('status', query.status);
  if (query.marketSnapshotId) p.set('market_snapshot_id', query.marketSnapshotId);
  if (query.dateFrom) p.set('date_from', query.dateFrom);
  if (query.dateTo) p.set('date_to', query.dateTo);
  return orchestratorGet<RunPage>(`${RUNS_PATH}?${p.toString()}`);
}

export function getRun(id: string, opts?: { quiet?: boolean }): Promise<OrchestratorResult<RunResponse>> {
  return orchestratorGet<RunResponse>(runPath(id), opts);
}

export function listRunResults(id: string, query: RunResultQuery): Promise<OrchestratorResult<RunResultPage>> {
  const p = new URLSearchParams({ limit: String(query.limit), offset: String(query.offset) });
  if (query.status) p.set('status', query.status);
  if (query.productKind) p.set('product_kind', query.productKind);
  if (query.bookId) p.set('book_id', query.bookId);
  if (query.q?.trim()) p.set('q', query.q.trim());
  if (query.sort) p.set('sort', query.sort);
  return orchestratorGet<RunResultPage>(`${runPath(id)}/results?${p.toString()}`);
}

export function getRunSummary(id: string, opts?: { quiet?: boolean }): Promise<OrchestratorResult<RunSummary>> {
  return orchestratorGet<RunSummary>(`${runPath(id)}/summary`, opts);
}

export function cancelRun(id: string): Promise<OrchestratorResult<RunResponse>> {
  return orchestratorPost<RunResponse>(`${runPath(id)}:cancel`, {});
}

export function rerunFailed(id: string): Promise<OrchestratorResult<RunResponse>> {
  return orchestratorPost<RunResponse>(`${runPath(id)}:rerun-failed`, {});
}

/** Download `GET /v1/runs/{id}/export.csv` (every result, position order). */
export function downloadRunCsv(id: string, filename = `run-${id.slice(0, 8)}.csv`): Promise<OrchestratorResult<void>> {
  return orchestratorDownload(`${runPath(id)}/export.csv`, filename);
}

/** `GET /v1/pricing-history/{id}`: the history row a run's result wrote. */
export function getPricingHistoryRow(id: string): Promise<OrchestratorResult<Record<string, unknown>>> {
  return orchestratorGet<Record<string, unknown>>(`/v1/pricing-history/${encodeURIComponent(id)}`);
}

// Derived figures ---------------------------------------------------------

export function isActive(status: RunStatus | string | undefined): boolean {
  return status === 'queued' || status === 'running';
}

/**
 * Every valuation of the run: the base valuation plus, on a sensitivity run,
 * each position under each scenario (`overall_*`). Falls back to the base
 * counts when the backend sends no overall figures.
 */
export function overallProgress(p: Partial<RunProgress> | undefined | null): { done: number; total: number; scenarios: number } {
  if (!p) return { done: 0, total: 0, scenarios: 0 };
  const scenarios = p.scenarios ?? 0;
  if (typeof p.overall_total === 'number' && p.overall_total > 0) {
    return { done: Math.min(p.overall_done ?? 0, p.overall_total), total: p.overall_total, scenarios };
  }
  return { done: p.done ?? 0, total: p.total ?? 0, scenarios };
}

/** Overall done / total in [0, 1] (0 when nothing is planned yet). */
export function progressFraction(p: RunProgress | undefined): number {
  const { done, total } = overallProgress(p);
  if (!total) return 0;
  return Math.max(0, Math.min(1, done / total));
}

/** Wall time in ms: the run's own figure, else elapsed since start (a running run). */
export function wallMs(run: RunResponse, now: number = Date.now()): number | null {
  if (run.timing?.wall_ms != null) return run.timing.wall_ms;
  const start = run.timing?.started_at ? Date.parse(run.timing.started_at) : NaN;
  if (!Number.isFinite(start)) return null;
  const end = run.timing?.finished_at ? Date.parse(run.timing.finished_at) : now;
  return Math.max(0, end - start);
}

/** Trades per second: the run's figure, else done over the wall time. */
export function tradesPerSecond(run: RunResponse, now: number = Date.now()): number | null {
  if (run.timing?.trades_per_s != null) return run.timing.trades_per_s;
  const ms = wallMs(run, now);
  if (!ms || !run.progress?.done) return null;
  return run.progress.done / (ms / 1000);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s - m * 60);
  if (m < 60) return `${m} min ${rest} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function formatAmount(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** "1,234.56 EUR" lines, largest absolute first. */
export function npvByCurrencyLines(npv: Record<string, number> | undefined): Array<{ currency: string; value: number }> {
  return Object.entries(npv ?? {})
    .filter(([, v]) => Number.isFinite(v))
    .map(([currency, value]) => ({ currency, value }))
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
}

/** How many runner processes took part. */
export function runnerCount(timing: RunTiming | undefined): number | null {
  return timing?.runners?.length || null;
}

/** Positions without a value: refused + failed + timed out. */
export function unpricedCount(p: Pick<RunProgress, 'refused' | 'failed' | 'timed_out'> | Partial<RunProgress> | undefined | null): number {
  return (p?.refused ?? 0) + (p?.failed ?? 0) + (p?.timed_out ?? 0);
}

/** "started 8, settled 9" (adaptive) or "fixed at 8"; null when the run has no concurrency record. */
export function concurrencySentence(c: RunConcurrency | null | undefined): string | null {
  if (!c || c.initial == null) return null;
  if (!c.adaptive) return `fixed at ${c.initial}`;
  const parts = [`started ${c.initial}`];
  if (c.final != null) parts.push(`settled ${c.final}`);
  return parts.join(', ');
}

/** Product kinds by path: the run's own lists (manifest), else from `timing.by_product`. */
export function productPaths(run: RunResponse): { batch: string[]; perTrade: string[] } {
  const m = (run.manifest ?? {}) as { batch_products?: string[]; per_trade_products?: string[] };
  if (m.batch_products || m.per_trade_products) return { batch: m.batch_products ?? [], perTrade: m.per_trade_products ?? [] };
  const by = run.timing?.by_product ?? {};
  return {
    batch: Object.keys(by).filter(k => by[k]?.path === 'batch').sort(),
    perTrade: Object.keys(by).filter(k => by[k]?.path === 'per_trade').sort(),
  };
}

// Kinds ------------------------------------------------------------------

const KIND_LABEL: Record<RunKind, string> = {
  valuation: 'Valuation',
  pnl_roll: 'P&L revaluation',
  sensitivity: 'Sensitivities',
  block_build: 'Maintenance',
};

export const RUN_KINDS: RunKind[] = ['valuation', 'pnl_roll', 'sensitivity', 'block_build'];
/** The kinds a desk user sees: maintenance runs (`block_build`) only with "Show technical details". */
export const DESK_RUN_KINDS: RunKind[] = ['valuation', 'pnl_roll', 'sensitivity'];
export const MAINTENANCE_RUN_KINDS: RunKind[] = ['block_build'];

export function runKind(run: Pick<RunResponse, 'kind'>): string {
  return run.kind || 'valuation';
}

export function runKindLabel(kind: string | null | undefined): string {
  return KIND_LABEL[(kind || 'valuation') as RunKind] ?? kind ?? 'Run';
}

/** What the progress counts (the contract: trades, for every kind). */
export function progressUnit(run: Pick<RunResponse, 'kind' | 'progress'>): [string, string] {
  void run;
  return ['trade', 'trades'];
}
