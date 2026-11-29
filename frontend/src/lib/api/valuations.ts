/**
 * The valuations of one trade over time.
 *
 *   GET /v1/{product}/{id}/valuations   from, to, source (run|manual|all), latest, sort, limit, offset
 *
 * One row per pricing of the trade by reference: Price on the trade page
 * (`source: manual`) and every valuation run of a book that holds it
 * (`source: run`). A portal save resolves to its priced row. The shapes are
 * the generated orchestrator schemas. See docs/portfolio.md.
 */
import { orchestratorGet } from './orchestrator';
import type { components } from './_generated/orchestrator';
import type { OrchestratorResult } from './types';

type Schemas = components['schemas'];

export type TradeValuation = Schemas['TradeValuation'];
export type ValuationSummary = Schemas['ValuationSummary'];
export type TradeValuationPage = Schemas['TradeValuationPage'];
export type ValuationSource = 'run' | 'manual';

export interface ValuationQuery {
  from?: string;
  to?: string;
  source?: ValuationSource | 'all';
  /** One row per as_of and run (the last Price of a day). */
  latest?: boolean;
  /** `as_of`, `priced_at`, `npv`, `-` prefix for descending (default `-as_of`). */
  sort?: string;
  limit: number;
  offset: number;
}

/** The most rows one request returns. */
export const MAX_VALUATIONS = 1000;

export function valuationsPath(entityPath: string, id: string): string {
  return `${entityPath}/${encodeURIComponent(id)}/valuations`;
}

export function listTradeValuations(
  entityPath: string,
  id: string,
  query: ValuationQuery,
): Promise<OrchestratorResult<TradeValuationPage>> {
  const p = new URLSearchParams({ limit: String(query.limit), offset: String(query.offset) });
  if (query.from) p.set('from', query.from);
  if (query.to) p.set('to', query.to);
  if (query.source && query.source !== 'all') p.set('source', query.source);
  if (query.latest) p.set('latest', 'true');
  if (query.sort) p.set('sort', query.sort);
  return orchestratorGet<TradeValuationPage>(`${valuationsPath(entityPath, id)}?${p.toString()}`);
}

// Derived figures ---------------------------------------------------------

/** "Book · 2025-01-15" for a run row, "Price on this page" for a manual one. */
export function sourceLabel(v: Pick<TradeValuation, 'source' | 'book_name'>): string {
  if (v.source === 'run') return v.book_name ? `Run · ${v.book_name}` : 'Run';
  return 'Price on this page';
}

/** Rows that have an NPV to draw, oldest first (as_of, then written). */
export function chartRows(rows: TradeValuation[]): TradeValuation[] {
  return rows
    .filter(r => r.status === 'priced' && typeof r.npv === 'number' && Number.isFinite(r.npv) && r.as_of)
    .slice()
    .sort((a, b) => (a.as_of! < b.as_of! ? -1 : a.as_of! > b.as_of! ? 1 : a.priced_at < b.priced_at ? -1 : a.priced_at > b.priced_at ? 1 : 0));
}

/** The numeric leaves of a measures object as dotted paths (`extras.fair_rate`, `leg_npvs.0.npv`). */
export function flattenMeasures(value: unknown, prefix = '', out: Record<string, number | string> = {}): Record<string, number | string> {
  if (value === null || value === undefined) return out;
  if (Array.isArray(value)) {
    value.forEach((v, i) => flattenMeasures(v, prefix ? `${prefix}.${i}` : String(i), out));
    return out;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      flattenMeasures(v, prefix ? `${prefix}.${k}` : k, out);
    }
    return out;
  }
  if (typeof value === 'number' || typeof value === 'string') out[prefix] = value;
  else if (typeof value === 'boolean') out[prefix] = String(value);
  return out;
}

export interface CompareRow {
  key: string;
  a: number | string | null;
  b: number | string | null;
  /** b − a when both are numbers. */
  delta: number | null;
}

/** NPV first, then every measure either row has, in the order they come. */
export function compareValuations(a: TradeValuation, b: TradeValuation): CompareRow[] {
  const fa = { npv: a.npv ?? null, ...flattenMeasures(a.measures ?? {}) } as Record<string, number | string | null>;
  const fb = { npv: b.npv ?? null, ...flattenMeasures(b.measures ?? {}) } as Record<string, number | string | null>;
  const keys = [...new Set([...Object.keys(fa), ...Object.keys(fb)])];
  return keys.map(key => {
    const va = key in fa ? fa[key] : null;
    const vb = key in fb ? fb[key] : null;
    const delta = typeof va === 'number' && typeof vb === 'number' ? vb - va : null;
    return { key, a: va, b: vb, delta };
  });
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_COLUMNS = [
  'as_of',
  'priced_at',
  'status',
  'npv',
  'currency',
  'change',
  'previous_as_of',
  'source',
  'run_id',
  'book_name',
  'market_snapshot_id',
  'snapshot_name',
  'trade_version',
  'error_code',
  'error_message',
  'measures',
  'history_id',
] as const;

/** The rows as CSV (one line per valuation, measures as JSON). */
export function valuationsCsv(rows: TradeValuation[]): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const r of rows) {
    const record: Record<(typeof CSV_COLUMNS)[number], unknown> = {
      as_of: r.as_of,
      priced_at: r.priced_at,
      status: r.status,
      npv: r.npv,
      currency: r.currency,
      change: r.change,
      previous_as_of: r.previous_as_of,
      source: r.source,
      run_id: r.run_id,
      book_name: r.book_name,
      market_snapshot_id: r.market_snapshot_id,
      snapshot_name: r.snapshot_name,
      trade_version: r.trade_version,
      error_code: r.error?.code,
      error_message: r.error?.message,
      measures: r.measures && Object.keys(r.measures).length ? r.measures : null,
      history_id: r.history_id,
    };
    lines.push(CSV_COLUMNS.map(c => csvCell(record[c])).join(','));
  }
  return lines.join('\n') + '\n';
}

/** Save text as a file in the browser. */
export function downloadText(filename: string, text: string, type = 'text/csv'): void {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
