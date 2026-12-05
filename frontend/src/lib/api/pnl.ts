/**
 * P&L reports: how the value of a book moved between two valuation runs of
 * it, run A (older) and run B (newer), explained by leg. The runner computes
 * a report from the two runs' stored results plus one more pricing pass, the
 * roll (the common trades on snapshot A at B's date), and with the factor
 * split one more pass per changed market object.
 *
 *   POST   /v1/pnl-reports                  {book_id, run_a_id, run_b_id} or {book_id, snapshot_a_id, snapshot_b_id}, explain_by_factor → 202
 *   GET    /v1/pnl-reports                  newest first (book_id, status, run_id, limit / offset)
 *   GET    /v1/pnl-reports/{id}             progress, and once done the summary
 *   GET    /v1/pnl-reports/{id}/lines       one line per trade, paged (status, category, product_kind, currency, book_id, q, sort)
 *   GET    /v1/pnl-reports/{id}/export.csv  every line
 *   DELETE /v1/pnl-reports/{id}             soft delete (its passes still running are cancelled)
 *   GET    /v1/runs?pnl_report_id={id}      the passes (roll and factor runs) a report queued
 *
 * Identity, per currency and in the reporting currency, with C the cash the
 * common trades settled between the two dates (coupons received +, paid −;
 * carry = R − A + C, so the coupon paid in between counts as earned):
 *   P&L           = carry + market + new + removed + amended + residual
 *   NPV B − NPV A = P&L − cash + unpriced
 * (the waterfall's `cash_settled` step is − cash). The summary blocks (totals,
 * explain, breakdowns, context…) are free-form in the schema; the shapes below
 * are the ones the runner writes (docs/portfolio.md).
 */
import { orchestratorDelete, orchestratorDownload, orchestratorGet, orchestratorPost } from './orchestrator';
import type { components } from './_generated/orchestrator';
import type { OrchestratorResult } from './types';
import type { RunProgress, RunResponse, RunStatus } from './runs';

export const PNL_PATH = '/v1/pnl-reports';

type Schemas = components['schemas'];

export type PnlStatus = 'queued' | 'running' | 'done' | 'failed';
export type PnlStage = 'runs' | 'roll' | 'report' | 'finished';
export type LineStatus = 'ok' | 'residual' | 'excluded';
export type LineCategory = 'common' | 'new' | 'removed' | 'amended';

export const PNL_STATUSES: PnlStatus[] = ['queued', 'running', 'done', 'failed'];
export const LINE_STATUSES: LineStatus[] = ['ok', 'residual', 'excluded'];
export const LINE_CATEGORIES: LineCategory[] = ['common', 'new', 'removed', 'amended'];

/** At most this many changed market objects for the factor split (else 422 `pnl_too_many_factors`). */
export const MAX_FACTORS = 20;

/** The explain legs, in waterfall order (market sits between carry and new); they add up to NPV B − NPV A with `cash_settled` (− cash). */
export const LEGS = ['carry', 'market', 'new', 'removed', 'amended', 'residual', 'unpriced'] as const;
export type Leg = (typeof LEGS)[number];
/** The waterfall step for the cash the trades settled between the dates (− cash: it left the positions' value). */
export const CASH_SETTLED = 'cash_settled';

/** Sort keys of `/lines` (default: the position order, `seq`). */
export const LINE_SORT_KEYS = [
  'seq',
  'pnl',
  'pnl_reporting',
  'abs_pnl',
  'npv_a',
  'npv_b',
  'carry',
  'market',
  'residual',
  'cash',
  'name',
  'product_kind',
  'category',
  'status',
  'currency',
  'book',
  'counterparty',
] as const;

/** The legs, plus `cash` (part of the carry: the cash settled between the dates). */
export type LegAmounts = Record<Leg, number> & { cash?: number };

export interface CurrencyTotals extends LegAmounts {
  npv_a: number;
  npv_b: number;
  pnl: number;
}

export interface PnlTotals {
  npv_a: number | null;
  npv_b: number | null;
  pnl: number | null;
  by_currency: Record<string, CurrencyTotals>;
}

export interface PnlFactor {
  key: string;
  kind: string;
  id: string;
  name?: string | null;
  /** `changed` (another version), `added`, `removed`, `quotes_moved` (same version, a quote it reads moved). */
  change: string;
  version_a?: number | null;
  version_b?: number | null;
  quotes_moved?: number | null;
  pnl: number | null;
}

export type PnlExplain = { currency: string | null; npv_a: number | null; npv_b: number | null; pnl: number | null } & Record<Leg, number | null> & {
    /** Cash settled between the dates (in the carry); null on a report computed before the cash pass existed. */
    cash?: number | null;
    factors: PnlFactor[];
    cross_term: number | null;
    factor_lines_missing: number;
  };

export interface WaterfallStep {
  /** `npv_a`, a leg, `factor:<key>`, `cross_term`, `cash_settled`, `npv_b`. */
  step: string;
  value: number | null;
}

export interface PnlCounts {
  lines: number;
  common: number;
  new: number;
  removed: number;
  amended: number;
  ok: number;
  residual: number;
  excluded: number;
  fx_missing: number;
  /** Common trades whose product reports no flows (CDS, inflation swaps, equity options): their cash is not known. */
  cash_not_available?: number;
}

export interface BreakdownBucket {
  key: string | null;
  name: string | null;
  count: number;
  ok: number;
  residual_count: number;
  excluded: number;
  pnl_reporting: number | null;
  legs_reporting: LegAmounts | null;
  pnl_by_currency: Record<string, number>;
  fx_missing: number;
}

export type BreakdownDimension = 'by_book' | 'by_product' | 'by_currency' | 'by_counterparty';
export const BREAKDOWN_DIMENSIONS: BreakdownDimension[] = ['by_book', 'by_product', 'by_currency', 'by_counterparty'];

export interface LineError {
  code?: string;
  message?: string;
  /** `A` / `B` (the run without a value) or `roll`. */
  side?: string;
  details?: unknown;
  [key: string]: unknown;
}

export interface PnlMover {
  seq: number;
  trade_id: string;
  priced_trade_id?: string | null;
  trade_name?: string | null;
  product_kind: string;
  book_name?: string | null;
  counterparty?: string | null;
  category: LineCategory;
  status: LineStatus;
  currency?: string | null;
  npv_a?: number | null;
  npv_b?: number | null;
  npv_roll?: number | null;
  pnl?: number | null;
  pnl_reporting?: number | null;
  carry?: number | null;
  market?: number | null;
  residual?: number | null;
  cash?: number | null;
  driver?: string | null;
  error?: LineError | null;
}

export interface SnapshotContext {
  id: string;
  name?: string | null;
  as_of?: string | null;
  content_hash?: string | null;
  item_count?: number | null;
  quote_count?: number | null;
}

export interface MarketChange {
  key?: string;
  kind: string;
  id: string;
  name?: string | null;
  change: string;
  version_a?: number | null;
  version_b?: number | null;
  quotes_moved?: number | null;
  moved_quote_ids?: string[];
  /** Read at B's version by the roll (indices: fixings are history, not market). */
  in_roll?: boolean;
}

export interface FxRateUsed {
  currency: string;
  reporting_currency: string;
  rate: number | null;
  source?: string | null;
}

export interface ContextRun {
  id: string;
  as_of?: string | null;
  status?: string | null;
  created_at?: string | null;
  created_by?: string | null;
  engine_version?: string | null;
  wall_ms?: number | null;
  progress?: Partial<RunProgress> | null;
}

export interface PnlContext {
  book?: { id: string; name?: string | null; currency?: string | null };
  snapshot_a?: SnapshotContext;
  snapshot_b?: SnapshotContext;
  market_changes?: MarketChange[];
  quotes_moved?: number;
  quotes_compared?: number;
  roll_pin?: unknown;
  fx_rates?: FxRateUsed[];
  /** The runs as they were when the report was written; their live status is in `progress.runs` (A, B) and the passes list. */
  runs?: { a?: ContextRun; b?: ContextRun; roll?: ContextRun; cash?: ContextRun };
  include_sub_books?: boolean;
  engine_version?: string | null;
  platform_version?: string | null;
  created_by?: string | null;
  created_at?: string | null;
}

export interface PassProgress {
  done?: number;
  total?: number;
  passes?: number;
  status?: string;
}

export interface PnlProgress {
  stage: PnlStage;
  runs: { a?: ContextRun; b?: ContextRun };
  roll?: PassProgress | null;
  lines?: number | null;
  /** Every valuation of the report: runs A and B plus every pass (absent on older backends). */
  overall_total?: number;
  overall_done?: number;
  /** True while the passes are not queued yet (counted as B's positions). */
  overall_estimated?: boolean;
}

export interface FactorRun {
  key: string;
  id: string;
  kind: string;
  name?: string | null;
  change?: string;
  run_id?: string | null;
  version_a?: number | null;
  version_b?: number | null;
  quotes_moved?: number | null;
  pin?: unknown;
}

export interface PnlTiming {
  queued_at?: string;
  started_at?: string;
  runs_ready_at?: string;
  roll_queued_at?: string;
  finished_at?: string;
  roll_wall_ms?: number;
  cash_wall_ms?: number;
  factor_wall_ms?: number;
  compute_ms?: number;
  wall_ms?: number;
}

type ReportBase = Omit<
  Schemas['PnlReport'],
  'progress' | 'totals' | 'explain' | 'waterfall' | 'counts' | 'breakdowns' | 'top_movers' | 'top_refused' | 'context' | 'timing' | 'error' | 'factor_runs'
>;

export type PnlReport = ReportBase & {
  progress: PnlProgress;
  factor_runs?: FactorRun[];
  totals?: PnlTotals | null;
  explain?: PnlExplain | null;
  waterfall?: WaterfallStep[] | null;
  counts?: PnlCounts | null;
  breakdowns?: Partial<Record<BreakdownDimension, BreakdownBucket[]>> | null;
  top_movers?: PnlMover[] | null;
  top_refused?: PnlMover[] | null;
  context?: PnlContext;
  timing?: PnlTiming;
  error?: LineError | null;
};

export type PnlLine = Omit<Schemas['PnlLine'], 'error' | 'factors'> & {
  error?: LineError | null;
  factors?: { by_factor?: Record<string, number | null>; cross_term?: number | null } | null;
};

export interface PnlLinePage {
  items?: PnlLine[];
  page?: Partial<Schemas['CountedPageMeta']>;
  totals?: { ok: number; residual: number; excluded: number };
}

export interface PnlReportPage {
  items?: PnlReport[];
  page?: Partial<Schemas['PageMeta']>;
}

/** Two runs, or two snapshots (`allow_partial`: queue their runs even when a snapshot misses objects the book reads; else 422 `snapshot_incomplete`). */
export type PnlReportCreate =
  | { book_id: string; run_a_id: string; run_b_id: string; explain_by_factor?: boolean }
  | { book_id: string; snapshot_a_id: string; snapshot_b_id: string; explain_by_factor?: boolean; allow_partial?: boolean };

export interface PnlListQuery {
  bookId?: string;
  status?: PnlStatus;
  runId?: string;
  limit: number;
  offset: number;
}

export interface PnlLineQuery {
  status?: LineStatus;
  category?: LineCategory;
  productKind?: string;
  currency?: string;
  bookId?: string;
  q?: string;
  /** `abs_pnl`, `-abs_pnl`… (see LINE_SORT_KEYS). */
  sort?: string;
  limit: number;
  offset: number;
}

const reportPath = (id: string) => `${PNL_PATH}/${encodeURIComponent(id)}`;

export function createPnlReport(body: PnlReportCreate): Promise<OrchestratorResult<PnlReport>> {
  const out: Record<string, unknown> = { ...body };
  if (!out.explain_by_factor) delete out.explain_by_factor;
  if (!out.allow_partial) delete out.allow_partial;
  return orchestratorPost<PnlReport>(PNL_PATH, out);
}

export function listPnlReports(query: PnlListQuery): Promise<OrchestratorResult<PnlReportPage>> {
  const p = new URLSearchParams({ limit: String(query.limit), offset: String(query.offset) });
  if (query.bookId) p.set('book_id', query.bookId);
  if (query.status) p.set('status', query.status);
  if (query.runId) p.set('run_id', query.runId);
  return orchestratorGet<PnlReportPage>(`${PNL_PATH}?${p.toString()}`);
}

export function getPnlReport(id: string, opts?: { quiet?: boolean }): Promise<OrchestratorResult<PnlReport>> {
  return orchestratorGet<PnlReport>(reportPath(id), opts);
}

export function listPnlLines(id: string, query: PnlLineQuery): Promise<OrchestratorResult<PnlLinePage>> {
  const p = new URLSearchParams({ limit: String(query.limit), offset: String(query.offset) });
  if (query.status) p.set('status', query.status);
  if (query.category) p.set('category', query.category);
  if (query.productKind) p.set('product_kind', query.productKind);
  if (query.currency) p.set('currency', query.currency);
  if (query.bookId) p.set('book_id', query.bookId);
  if (query.q?.trim()) p.set('q', query.q.trim());
  if (query.sort) p.set('sort', query.sort);
  return orchestratorGet<PnlLinePage>(`${reportPath(id)}/lines?${p.toString()}`);
}

export function deletePnlReport(id: string): Promise<OrchestratorResult<void>> {
  return orchestratorDelete(reportPath(id));
}

export function downloadPnlCsv(id: string, filename = `pnl-${id.slice(0, 8)}.csv`): Promise<OrchestratorResult<void>> {
  return orchestratorDownload(`${reportPath(id)}/export.csv`, filename);
}

/** The passes a report queued (the roll, then one per factor), oldest first. */
export async function listReportPasses(id: string): Promise<OrchestratorResult<{ items?: RunResponse[] }>> {
  const p = new URLSearchParams({ kind: 'all', pnl_report_id: id, limit: '50', offset: '0' });
  return orchestratorGet<{ items?: RunResponse[] }>(`/v1/runs?${p.toString()}`, { quiet: true });
}

// Derived figures ---------------------------------------------------------

export function isReportActive(status: PnlStatus | string | undefined): boolean {
  return status === 'queued' || status === 'running';
}

export function reportTitle(r: Pick<PnlReport, 'book_name' | 'book_id'>): string {
  return r.book_name || `Book ${r.book_id.slice(0, 8)}`;
}

export function reportFilename(r: Pick<PnlReport, 'book_name' | 'book_id' | 'as_of_a' | 'as_of_b' | 'id'>): string {
  return `PnL-${reportTitle(r).replace(/[^A-Za-z0-9]+/g, '-')}-${r.as_of_a}-${r.as_of_b}-${r.id.slice(0, 8)}.csv`;
}

const STAGE_LABEL: Record<PnlStage, string> = {
  runs: 'Waiting for valuations A and B',
  roll: 'Revaluing for the carry',
  report: 'Computing the lines',
  finished: 'Finished',
};

export function stageLabel(stage: PnlStage | string | undefined): string {
  return STAGE_LABEL[stage as PnlStage] ?? String(stage ?? '');
}

/**
 * One number in [0, 1] for a report in progress: the runs stage counts for
 * the first half (A + B), the passes for the second.
 */
export function reportProgressFraction(r: Pick<PnlReport, 'status' | 'progress'>): number {
  if (r.status === 'done') return 1;
  const p = r.progress;
  if (!p) return 0;
  // Every valuation (A, B and all passes) when the backend counts them.
  if (typeof p.overall_total === 'number' && p.overall_total > 0) {
    return Math.max(0, Math.min(1, (p.overall_done ?? 0) / p.overall_total));
  }
  const frac = (run?: ContextRun) => {
    if (!run) return 0;
    if (run.status === 'done') return 1;
    const pr = run.progress;
    return pr && pr.total ? Math.min(1, (pr.done ?? 0) / pr.total) : 0;
  };
  if (p.stage === 'runs') return 0.5 * ((frac(p.runs?.a) + frac(p.runs?.b)) / 2);
  if (p.stage === 'roll') {
    const roll = p.roll;
    return 0.5 + 0.45 * (roll && roll.total ? Math.min(1, (roll.done ?? 0) / roll.total) : 0);
  }
  if (p.stage === 'report') return 0.97;
  return 1;
}

/** The trade currencies without a rate to the reporting currency in snapshot B (the report's `fx_missing_currencies`). */
export function fxMissingCurrencies(r: Pick<PnlReport, 'fx_missing_currencies'>): string[] {
  return [...(r.fx_missing_currencies ?? [])].sort();
}

/** A factor's display name (market object name, else kind + short id). */
export function factorName(f: Pick<PnlFactor, 'name' | 'kind' | 'id'>): string {
  return f.name || `${f.kind} ${String(f.id).slice(0, 8)}`;
}

const LEG_LABEL: Record<string, string> = {
  npv_a: 'NPV A',
  npv_b: 'NPV B',
  carry: 'Carry',
  market: 'Market',
  new: 'New trades',
  removed: 'Removed trades',
  amended: 'Amended trades',
  residual: 'Residual',
  unpriced: 'Unpriced',
  cash: 'Cash received',
  cash_settled: 'Cash settled',
  cross_term: 'Cross term',
  pnl: 'P&L',
};

export const LEG_HELP: Record<string, string> = {
  carry: 'Snapshot A’s market rolled to B’s date, plus the cash settled in between: accrual, roll-down along the curves, a fixing replacing its forecast.',
  cash: 'Coupons, redemptions and settlements paid between the two dates (received +, paid −), in the carry: they left the positions’ value but were earned.',
  cash_settled: 'The cash settled between the dates left the positions: NPV B is lower by what was received (− cash).',
  market: 'Snapshot B’s market against snapshot A’s, both at B’s date, on the trades common to both runs.',
  new: 'Trades in run B only: their value in B.',
  removed: 'Trades in run A only: minus their value in A.',
  amended: 'Trades whose version, quantity or currency changed between the runs: value B − value A.',
  residual: 'Trades in both valuations that could not be revalued for the carry: value B − value A, unexplained.',
  unpriced: 'Trades refused or failed in run A or run B: no P&L, only their effect on the NPVs.',
  cross_term: 'What the changed objects do together: the market move minus the sum of the factors.',
};

/** The P&L of a waterfall's steps: every leg but the unpriced one and the cash settled (they move the NPVs, they are not P&L). */
export function pnlOfSteps(steps: WaterfallStep[]): number {
  return steps.filter(s => s.step !== 'npv_a' && s.step !== 'npv_b' && s.step !== 'unpriced' && s.step !== CASH_SETTLED).reduce((acc, s) => acc + (s.value ?? 0), 0);
}

/** Label of a waterfall step / leg / driver (`factor:<key>` and `market:<key>` by the factor's name). */
export function stepLabel(step: string, factors: PnlFactor[] = []): string {
  const m = step.match(/^(?:factor|market):(.+)$/);
  if (m) {
    const f = factors.find(x => x.key === m[1]);
    return f ? factorName(f) : m[1];
  }
  return LEG_LABEL[step] ?? step;
}

export function driverLabel(driver: string | null | undefined, factors: PnlFactor[] = []): string {
  if (!driver) return '—';
  if (driver.startsWith('market:')) return `Market · ${stepLabel(driver, factors)}`;
  return stepLabel(driver, factors);
}

/**
 * The waterfall's steps in one currency: the report's own steps in the
 * reporting currency (with the factor split when on), or built from the
 * per-currency totals for a trade currency (no factor split there).
 */
export function waterfallSteps(r: PnlReport, currency: string | null): WaterfallStep[] | null {
  const reporting = r.reporting_currency ?? null;
  if (currency === null || currency === reporting) {
    if (r.waterfall && r.waterfall.length) return r.waterfall;
    if (currency === null) return null;
    // No converted waterfall (an FX rate is missing): the trades in that currency, like any other.
  }
  const t = currency ? r.totals?.by_currency?.[currency] : undefined;
  if (!t) return null;
  const legs = LEGS.filter(leg => leg !== 'unpriced').map(leg => ({ step: leg, value: t[leg] }));
  const cash = t.cash != null ? [{ step: CASH_SETTLED, value: -t.cash }] : [];
  return [{ step: 'npv_a', value: t.npv_a }, ...legs, ...cash, { step: 'unpriced', value: t.unpriced }, { step: 'npv_b', value: t.npv_b }];
}

export interface WaterfallBar {
  step: string;
  label: string;
  measure: 'absolute' | 'relative' | 'total';
  value: number;
  /** Running total after this bar. */
  end: number;
  start: number;
}

/** The steps as bars with their running totals (null values count as 0). */
export function waterfallBars(steps: WaterfallStep[], factors: PnlFactor[] = []): WaterfallBar[] {
  let running = 0;
  return steps.map((s, i) => {
    const v = s.value ?? 0;
    const first = i === 0;
    const last = i === steps.length - 1 && s.step === 'npv_b';
    if (first) {
      running = v;
      return { step: s.step, label: stepLabel(s.step, factors), measure: 'absolute', value: v, start: 0, end: v };
    }
    if (last) return { step: s.step, label: stepLabel(s.step, factors), measure: 'total', value: v, start: 0, end: v };
    const start = running;
    running += v;
    return { step: s.step, label: stepLabel(s.step, factors), measure: 'relative', value: v, start, end: running };
  });
}

/**
 * The value axis of a waterfall: the range of the running totals between A
 * and B, padded, so that the legs are visible next to NPVs much larger than
 * them. `fromZero` false means the axis does not start at 0 (say so).
 */
export function waterfallRange(bars: WaterfallBar[]): { range: [number, number]; fromZero: boolean } {
  const points = bars.flatMap(b => (b.measure === 'relative' ? [b.start, b.end] : [b.end]));
  if (!points.length) return { range: [-1, 1], fromZero: true };
  let lo = Math.min(...points);
  let hi = Math.max(...points);
  const moves = bars.filter(b => b.measure === 'relative').map(b => Math.abs(b.value));
  const span = Math.max(hi - lo, ...moves, Math.abs(hi) * 1e-9, 1e-9);
  lo -= span * 0.12;
  hi += span * 0.12;
  // Start at 0 when 0 is close to the data anyway (within one span).
  if (lo > 0 && lo <= span) return { range: [0, hi], fromZero: true };
  if (hi < 0 && -hi <= span) return { range: [lo, 0], fromZero: true };
  return { range: [lo, hi], fromZero: lo <= 0 && hi >= 0 };
}

export function formatPnl(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (v > 0) return `+${s}`;
  if (v < 0) return `−${s}`;
  return s;
}

/** Short form for chart labels: +1.23M, −45.6k. */
export function formatCompact(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  const units: Array<[number, string]> = [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'k'],
  ];
  for (const [n, u] of units) {
    if (a >= n) return `${sign}${(a / n).toLocaleString('en-US', { maximumFractionDigits: a / n < 10 ? 2 : a / n < 100 ? 1 : 0 })}${u}`;
  }
  return `${sign}${a.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

/**
 * The A of "P&L vs previous run": the book's latest finished valuation run on
 * an earlier date (day over day); only when there is none, an earlier run on
 * the same date.
 */
export function previousRun(run: Pick<RunResponse, 'id' | 'book_id' | 'as_of' | 'created_at'>, candidates: RunResponse[]): RunResponse | null {
  const usable = candidates.filter(c => c.id !== run.id && c.book_id === run.book_id && (c.kind ?? 'valuation') === 'valuation' && c.status === 'done');
  const newest = (xs: RunResponse[]) => [...xs].sort((x, y) => (x.as_of === y.as_of ? (x.created_at < y.created_at ? 1 : -1) : x.as_of < y.as_of ? 1 : -1))[0] ?? null;
  return newest(usable.filter(c => c.as_of < run.as_of)) ?? newest(usable.filter(c => c.as_of === run.as_of && c.created_at < run.created_at));
}

export type { RunStatus };
