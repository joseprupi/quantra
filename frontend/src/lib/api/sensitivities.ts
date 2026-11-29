/**
 * Sensitivity runs: a base valuation of a book plus one scenario per bumped
 * curve quote (`per_quote`) or per curve (`parallel`); each trade's delta is
 * the scenario position NPV minus the base one, in the trade's currency, for
 * the run's bump (no FX conversion).
 *
 *   POST /v1/runs                                {kind: "sensitivity", book_id, market_snapshot_id, sensitivity: {bump_bp, mode, curve_ids}, config: {allow_partial}}
 *   POST /v1/runs/sensitivity-preview          nothing queued: the curves the book uses, the scenario count, the cap
 *   GET  /v1/runs/{id}/sensitivities?group_by=…  pillar | curve | trade | sub_book | product | currency (paged; `trade_id` = one trade)
 *   GET  /v1/runs/{id}/sensitivities/summary     base NPV by currency, per-curve totals, scenarios, timing
 *   GET  /v1/runs/{id}/sensitivities/export.csv  one line per (trade, scenario)
 *   GET  /v1/runs/{id}/summary                   the base valuation's totals (refused trades by code)
 */
import { orchestratorDownload, orchestratorGet, orchestratorPost } from './orchestrator';
import type { components } from './_generated/orchestrator';
import type { OrchestratorResult } from './types';
import { toApiError } from './apiError';
import { RUNS_PATH, type RunResponse } from './runs';

type Schemas = components['schemas'];

export type SensitivityMode = Schemas['SensitivityPage']['mode'];
export type SensitivityGroupBy = Schemas['SensitivityPage']['group_by'];
export type SensitivityRow = Schemas['SensitivityRow'];
export type SensitivityPage = Schemas['SensitivityPage'];
export type SensitivitySummary = Schemas['SensitivitySummary'];
export type SensitivityScenario = Schemas['SensitivityScenario'];
export type SensitivityCurveTotal = Schemas['SensitivityCurveTotal'];
export type SensitivityTiming = Schemas['SensitivityTiming'];
export type ScenarioCounts = Schemas['SensitivityScenarioCounts'];
export type SensitivityConfig = Schemas['SensitivityConfig'];
export type SensitivityPreview = Schemas['SensitivityPreview'];
export type SensitivityPreviewCurve = Schemas['SensitivityPreviewCurve'];

export const SENSITIVITY_MODES: Array<{ mode: SensitivityMode; label: string; help: string }> = [
  { mode: 'per_quote', label: 'By curve and maturity', help: 'Each quote of each curve bumped on its own: a sensitivity per maturity.' },
  { mode: 'parallel', label: 'Parallel shift', help: 'Every quote of a curve bumped together: one sensitivity per curve.' },
];

export const DEFAULT_BUMP_BP = 1;
/** The API refuses a bump larger than this in size. */
export const MAX_BUMP_BP = 1000;

/** Sort keys of `GET /v1/runs/{id}/sensitivities` (`-` = descending). */
export const SENSITIVITY_SORT_KEYS = ['delta', 'abs_delta', 'trades', 'name', 'currency'] as const;

export interface SensitivityRunBody {
  book_id: string;
  market_snapshot_id: string;
  bump_bp: number;
  mode: SensitivityMode;
  /** null: every curve the book's trades use. */
  curve_ids: string[] | null;
  allow_partial?: boolean;
}

export interface SensitivityQuery {
  groupBy: SensitivityGroupBy;
  curveId?: string;
  /** One trade's deltas (the position's trade record id, `trade_id` of the trade rows). */
  tradeId?: string;
  /** Name substring (curve, trade or book name). */
  q?: string;
  sort?: string;
  limit?: number;
  offset?: number;
}

/** Quotes that could not be bumped, grouped by code (from the summary's scenario list). */
export interface ScenarioRefusal {
  code: string;
  count: number;
  sample_message: string | null;
  /** "EUR ESTR (books) 2Y", … (the first few). */
  examples: string[];
}

/** The run's bump settings (`run.sensitivity`, else the config). */
export function sensitivityConfig(run: RunResponse): { bumpBp: number | null; mode: SensitivityMode | null; curveIds: string[] | null } {
  const sens = ((run as { sensitivity?: SensitivityConfig | null }).sensitivity ?? (run.config as { sensitivity?: SensitivityConfig } | undefined)?.sensitivity ?? {}) as SensitivityConfig;
  return { bumpBp: typeof sens.bump_bp === 'number' ? sens.bump_bp : null, mode: sens.mode ?? null, curveIds: sens.curve_ids ?? null };
}

export function createSensitivityRun(body: SensitivityRunBody): Promise<OrchestratorResult<RunResponse>> {
  return orchestratorPost<RunResponse>(RUNS_PATH, {
    kind: 'sensitivity',
    book_id: body.book_id,
    market_snapshot_id: body.market_snapshot_id,
    sensitivity: { bump_bp: body.bump_bp, mode: body.mode, curve_ids: body.curve_ids && body.curve_ids.length ? body.curve_ids : null },
    ...(body.allow_partial ? { config: { allow_partial: true } } : {}),
  });
}

export interface SensitivityPreviewBody {
  book_id: string;
  /** null: the latest frozen snapshot. */
  market_snapshot_id: string | null;
  bump_bp: number;
  mode: SensitivityMode;
  /** null: every curve the book's positions read. */
  curve_ids: string[] | null;
}

/**
 * What `POST /v1/runs` would plan, without queuing anything: every curve the
 * book's positions read that the snapshot holds (`selected` = in the choice),
 * the scenario count of the choice (refused ones included), the cap.
 */
export function previewSensitivityRun(body: SensitivityPreviewBody, opts?: { quiet?: boolean }): Promise<OrchestratorResult<SensitivityPreview>> {
  return orchestratorPost<SensitivityPreview>(
    `${RUNS_PATH}/sensitivity-preview`,
    {
      book_id: body.book_id,
      market_snapshot_id: body.market_snapshot_id,
      include_sub_books: true,
      sensitivity: { bump_bp: body.bump_bp, mode: body.mode, curve_ids: body.curve_ids && body.curve_ids.length ? body.curve_ids : null },
    },
    opts,
  );
}

const sensPath = (runId: string) => `${RUNS_PATH}/${encodeURIComponent(runId)}/sensitivities`;

export function listSensitivities(runId: string, query: SensitivityQuery, opts?: { quiet?: boolean }): Promise<OrchestratorResult<SensitivityPage>> {
  const p = new URLSearchParams({ group_by: query.groupBy });
  if (query.curveId) p.set('curve_id', query.curveId);
  if (query.tradeId) p.set('trade_id', query.tradeId);
  if (query.q?.trim()) p.set('q', query.q.trim());
  if (query.sort) p.set('sort', query.sort);
  if (query.limit !== undefined) p.set('limit', String(query.limit));
  if (query.offset !== undefined) p.set('offset', String(query.offset));
  return orchestratorGet<SensitivityPage>(`${sensPath(runId)}?${p.toString()}`, opts);
}

export function getSensitivitySummary(runId: string, opts?: { quiet?: boolean }): Promise<OrchestratorResult<SensitivitySummary>> {
  return orchestratorGet<SensitivitySummary>(`${sensPath(runId)}/summary`, opts);
}

export function downloadSensitivityCsv(runId: string, filename = `sensitivities-${runId.slice(0, 8)}.csv`): Promise<OrchestratorResult<void>> {
  return orchestratorDownload(`${sensPath(runId)}/export.csv`, filename);
}

/** The refused scenarios of a summary, by code (largest count first). */
export function scenarioRefusals(list: SensitivityScenario[] | null | undefined): ScenarioRefusal[] {
  const map = new Map<string, ScenarioRefusal>();
  for (const s of list ?? []) {
    if (s.method !== 'refused') continue;
    const code = s.code || 'refused';
    const r = map.get(code) ?? { code, count: 0, sample_message: s.message ?? null, examples: [] };
    r.count += 1;
    const label = [s.curve_name, s.pillar ?? s.quote_label].filter(Boolean).join(' ');
    if (label && r.examples.length < 5) r.examples.push(label);
    map.set(code, r);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

/** Scenarios that ran but could not re-price some trades, grouped by the first error's code. */
export function scenarioFailures(list: SensitivityScenario[] | null | undefined): Array<ScenarioRefusal & { trades: number }> {
  const map = new Map<string, ScenarioRefusal & { trades: number }>();
  for (const s of list ?? []) {
    if (!s.failed_trades || s.method === 'refused') continue;
    const code = s.code || 'failed';
    const r = map.get(code) ?? { code, count: 0, trades: 0, sample_message: s.message ?? null, examples: [] };
    r.count += 1;
    r.trades += s.failed_trades;
    const label = [s.curve_name, s.pillar ?? s.quote_label].filter(Boolean).join(' ');
    if (label && r.examples.length < 5) r.examples.push(label);
    map.set(code, r);
  }
  return [...map.values()].sort((a, b) => b.trades - a.trades || a.code.localeCompare(b.code));
}

/** Planned scenarios no re-priced trade's market uses (or not reached yet). */
export function unusedScenarios(list: SensitivityScenario[] | null | undefined): number {
  return (list ?? []).filter(s => s.method === 'unused').length;
}

/** 422 for too many scenarios: the count and the cap, when the error says them. */
export function parseTooManyScenarios(error: unknown): { count: number | null; cap: number | null; curves: number | null; message: string } | null {
  if (!error) return null;
  const err = toApiError(error);
  if (err.code !== 'sensitivity_too_many_scenarios') return null;
  const num = (...keys: string[]) => {
    for (const d of err.details) for (const k of keys) if (typeof d[k] === 'number') return d[k] as number;
    return null;
  };
  return { count: num('scenarios'), cap: num('limit'), curves: num('curves'), message: err.message };
}

// Pillars ------------------------------------------------------------------

const UNIT_DAYS: Record<string, number> = { D: 1, W: 7, M: 30.4375, Y: 365.25 };
const SPECIAL: Record<string, number> = { ON: 1, TN: 2, SN: 3, SW: 7 };

/**
 * A pillar's maturity in days, for ordering: "ON" / "TN" / "SN", "3M",
 * "10Y", "1Y6M", an ISO date (days from 1970), else null.
 */
export function pillarDays(label: string | null | undefined): number | null {
  if (!label) return null;
  const s = label.trim().toUpperCase();
  if (SPECIAL[s] !== undefined) return SPECIAL[s];
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const t = Date.parse(`${s}T00:00:00Z`);
    return Number.isFinite(t) ? t / 86_400_000 : null;
  }
  const parts = [...s.matchAll(/(\d+(?:\.\d+)?)\s*([DWMY])/g)];
  if (!parts.length || parts.map(m => m[0]).join('').replace(/\s/g, '') !== s.replace(/\s/g, '')) return null;
  return parts.reduce((sum, m) => sum + Number(m[1]) * UNIT_DAYS[m[2]], 0);
}

/** Rows in maturity order: by the pillar's tenor or date, else the quote index, else as given. */
export function orderPillars<T extends Pick<SensitivityRow, 'pillar' | 'quote_index' | 'quote_label'>>(rows: T[]): T[] {
  return rows
    .map((r, i) => ({ r, i, d: pillarDays(r.pillar ?? r.quote_label ?? null) }))
    .sort((a, b) => {
      const allDays = a.d !== null && b.d !== null;
      if (allDays && a.d !== b.d) return a.d! - b.d!;
      const qa = a.r.quote_index ?? null;
      const qb = b.r.quote_index ?? null;
      if (qa !== null && qb !== null && qa !== qb) return qa - qb;
      if (a.d !== null && b.d === null) return -1;
      if (a.d === null && b.d !== null) return 1;
      return a.i - b.i;
    })
    .map(x => x.r);
}

export function pillarLabel(r: Pick<SensitivityRow, 'pillar' | 'quote_label' | 'quote_index'>): string {
  return r.pillar || r.quote_label || (r.quote_index != null ? `#${r.quote_index}` : '—');
}

/** Per-pillar rows grouped by curve (first-seen order), each in maturity order, with the curve's sum. */
export interface Ladder {
  /** `<curve id>|<currency>`: a curve used by trades in two currencies has two ladders. */
  key: string;
  curveId: string;
  curveName: string;
  currency: string | null;
  rows: SensitivityRow[];
  sum: number;
}

export function laddersByCurve(rows: SensitivityRow[]): Ladder[] {
  const map = new Map<string, Ladder>();
  for (const r of rows) {
    const curveId = r.curve_id ?? '—';
    const id = `${curveId}|${r.currency ?? ''}`;
    const g = map.get(id) ?? { key: id, curveId, curveName: r.curve_name || (r.curve_id ? `Curve ${r.curve_id.slice(0, 8)}` : '—'), currency: r.currency ?? null, rows: [], sum: 0 };
    g.rows.push(r);
    if (r.delta != null && Number.isFinite(r.delta)) g.sum += r.delta;
    map.set(id, g);
  }
  return [...map.values()].map(g => ({ ...g, rows: orderPillars(g.rows) }));
}

/** A delta with a sign and two decimals ("+1,234.56", "-0.12", "0.00"). */
export function formatDelta(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (Number(s.replace(/,/g, '')) === 0) return (0).toFixed(digits);
  return `${v < 0 ? '-' : '+'}${s}`;
}
