// An in-memory stand-in for the valuation-run routes (`/v1/runs`, the
// `:value` shortcut, results, summary, cancel, rerun-failed, a history row),
// on top of the portfolio fake (books, positions, snapshots). A run advances
// by `state.step` positions on every `GET /v1/runs/{id}` (the poll), so a
// test drives a run to done by letting the page poll.
import type { OrchestratorResult } from '../lib/api/types';
import type { ResultStatus, RunResponse, RunResult, RunSummary, SummaryBucket } from '../lib/api/runs';
import { createFakePortfolioApi } from './fakePortfolioApi';

const ok = <T,>(data: T): OrchestratorResult<T> => ({ ok: true, data, duration_ms: 1, requestId: 'req-1' });
const fail = (httpStatus: number, code: string, error: string, details?: Array<Record<string, unknown>>): OrchestratorResult<never> => ({
  ok: false,
  httpStatus,
  envelope: { code, error, request_id: 'req-err', ...(details ? { details } : {}) },
  duration_ms: 1,
});
const T0 = '2026-11-20T10:00:00Z';

export interface FakeRunTrade {
  product_kind: string;
  trade_id: string;
  trade_name: string;
  currency: string;
  npv: number;
  book_id: string;
  book_name: string;
  /** Priced unless set. */
  status?: ResultStatus;
  error?: { code: string; message: string; field?: string };
}

export function createFakeRunsApi() {
  const base = createFakePortfolioApi();
  const runs: RunResponse[] = [];
  const results: Record<string, RunResult[]> = {};
  const state = {
    runs,
    results,
    /** The trades a new run values (in position order). */
    trades: [] as FakeRunTrade[],
    /** Positions a poll advances a running run by. */
    step: 1000,
    reportingCurrency: 'EUR',
    /** FX to the reporting currency (missing → fx_missing). */
    fx: { EUR: 1, USD: 0.9 } as Record<string, number>,
    history: {} as Record<string, Record<string, unknown>>,
  };
  let seq = 0;

  const split = (full: string) => {
    const [path, qs] = full.split('?');
    return { path, query: new URLSearchParams(qs ?? '') };
  };

  function makeRun(bookId: string, snapshotId: string, config: Record<string, unknown> = {}, subset?: FakeRunTrade[], source?: string): RunResponse {
    const id = `run-${++seq}`;
    const book = base.state.books.find(b => b.id === bookId);
    const snap = base.state.snapshots.find(s => s.id === snapshotId);
    const trades = subset ?? state.trades;
    const run: RunResponse = {
      id,
      kind: 'valuation',
      book_id: bookId,
      book_name: book?.name ?? null,
      market_snapshot_id: snapshotId,
      market_snapshot_name: snap?.name ?? null,
      as_of: snap?.as_of ?? '2026-11-19',
      config: { include_sub_books: true, batch_size: 250, include_flows: false, ...config },
      status: 'queued',
      progress: { total: trades.length, done: 0, priced: 0, refused: 0, failed: 0, timed_out: 0 },
      timing: { queued_at: T0 },
      engine_version: '0.17.0',
      platform_version: '0.10.2',
      created_by: 'dev-user',
      manifest: { book: { currency: state.reportingCurrency } },
      source_run_id: source ?? null,
      created_at: T0,
      updated_at: T0,
    };
    runs.unshift(run);
    results[id] = [];
    (run as unknown as { _trades: FakeRunTrade[] })._trades = trades;
    return run;
  }

  function advance(run: RunResponse) {
    if (run.status === 'queued') {
      run.status = 'running';
      run.timing = { ...run.timing, started_at: T0 };
      return;
    }
    if (run.status !== 'running') return;
    const trades = (run as unknown as { _trades: FakeRunTrade[] })._trades;
    const rows = results[run.id];
    const stop = run.cancel_requested ? rows.length : Math.min(trades.length, rows.length + state.step);
    for (let i = rows.length; i < stop; i++) {
      const t = trades[i];
      const status = t.status ?? 'priced';
      const fx = state.fx[t.currency];
      rows.push({
        run_id: run.id,
        position_id: `pos-${t.trade_id}`,
        book_id: t.book_id,
        book_name: t.book_name,
        product_kind: t.product_kind,
        trade_id: t.trade_id,
        trade_name: t.trade_name,
        quantity: 1,
        status,
        npv: status === 'priced' ? t.npv : null,
        currency: t.currency,
        position_npv: status === 'priced' ? t.npv : null,
        npv_reporting: status === 'priced' && fx !== undefined ? t.npv * fx : null,
        reporting_currency: state.reportingCurrency,
        fx_rate: fx ?? null,
        fx_missing: status === 'priced' && fx === undefined,
        measures: status === 'priced' ? { fair_rate: 0.025 } : {},
        pricing_history_id: `hist-${t.trade_id}`,
        error: t.error ? { ...t.error } : null,
      });
    }
    const count = (s: ResultStatus) => rows.filter(r => r.status === s).length;
    run.progress = { total: trades.length, done: rows.length, priced: count('priced'), refused: count('refused'), failed: count('failed'), timed_out: count('timed_out') };
    run.timing = { ...run.timing, wall_ms: 1000 * Math.max(1, rows.length / 1000), engine_requests: Math.ceil(rows.length / 250) };
    if (run.cancel_requested) {
      run.status = 'cancelled';
      run.timing = { ...run.timing, finished_at: T0 };
    } else if (rows.length >= trades.length) {
      run.status = 'done';
      run.timing = { ...run.timing, finished_at: T0, trades_per_s: rows.length / ((run.timing.wall_ms ?? 1000) / 1000) };
      const kinds = [...new Set(trades.map(t => t.product_kind))];
      run.timing.runners = ['runner-a', 'runner-b'];
      run.timing.concurrency = { adaptive: true, initial: 8, final: 9, max: 10, min: 2, ceiling: 64, adjustments: [{ t_ms: 120, limit: 2, ratio: null, reason: 'probe' }, { t_ms: 900, limit: 9, ratio: 1.05, reason: 'latency' }] };
      run.timing.by_product = Object.fromEntries(
        kinds.map(k => [k, { path: k === 'equity_options' ? 'per_trade' : 'batch', trades: trades.filter(t => t.product_kind === k).length, tasks: 1, markets: 1, batches: 1, splits: 0, engine_requests: 1 }]),
      );
      run.manifest = { ...run.manifest, batch_products: kinds.filter(k => k !== 'equity_options').sort(), per_trade_products: kinds.filter(k => k === 'equity_options') };
    }
  }

  function bucket(rows: RunResult[], key: (r: RunResult) => string | null, name?: (r: RunResult) => string | null): SummaryBucket[] {
    const map = new Map<string | null, SummaryBucket & { npv: Record<string, number> }>();
    for (const r of rows) {
      const k = key(r);
      const b = map.get(k) ?? { key: k as string | null, name: name?.(r) ?? null, count: 0, priced: 0, refused: 0, failed: 0, timed_out: 0, npv: {}, npv_reporting: null, fx_missing: 0 };
      b.count += 1;
      b[r.status] = (b[r.status] ?? 0) + 1;
      if (r.position_npv != null && r.currency) b.npv[r.currency] = (b.npv[r.currency] ?? 0) + r.position_npv;
      if (r.npv_reporting != null) b.npv_reporting = (b.npv_reporting ?? 0) + r.npv_reporting;
      if (r.fx_missing) b.fx_missing = (b.fx_missing ?? 0) + 1;
      map.set(k, b);
    }
    return [...map.values()];
  }

  function summary(run: RunResponse): RunSummary {
    const rows = results[run.id];
    const all = bucket(rows, () => 'all')[0];
    const errors = new Map<string, { status: ResultStatus; code: string; count: number; sample_message: string }>();
    for (const r of rows) {
      if (!r.error) continue;
      const k = `${r.status}:${r.error.code}`;
      const e = errors.get(k) ?? { status: r.status, code: r.error.code, count: 0, sample_message: r.error.message };
      e.count += 1;
      errors.set(k, e);
    }
    return {
      run_id: run.id,
      status: run.status,
      reporting_currency: state.reportingCurrency,
      counts: { priced: all?.priced ?? 0, refused: all?.refused ?? 0, failed: all?.failed ?? 0, timed_out: all?.timed_out ?? 0 },
      npv_by_currency: all?.npv ?? {},
      npv_reporting: all?.npv_reporting ?? null,
      fx_missing: all?.fx_missing ?? 0,
      by_currency: bucket(rows, r => r.currency ?? null),
      by_product: bucket(rows, r => r.product_kind),
      by_book: bucket(rows, r => r.book_id ?? null, r => r.book_name ?? null),
      errors: [...errors.values()],
    };
  }

  function get(full: string): OrchestratorResult<unknown> | null {
    const { path, query } = split(full);
    if (path === '/v1/runs') {
      base.calls.push({ method: 'GET', path: full });
      let rows = runs;
      if (query.get('book_id')) rows = rows.filter(r => r.book_id === query.get('book_id'));
      if (query.get('status')) rows = rows.filter(r => r.status === query.get('status'));
      const limit = Number(query.get('limit') ?? 50);
      const offset = Number(query.get('offset') ?? 0);
      return ok({ items: rows.slice(offset, offset + limit), page: { limit, offset, has_more: offset + limit < rows.length } });
    }
    let m = path.match(/^\/v1\/runs\/([^/]+)$/);
    if (m) {
      base.calls.push({ method: 'GET', path: full });
      const run = runs.find(r => r.id === m![1]);
      if (!run) return fail(404, 'run_not_found', 'Run not found');
      advance(run);
      return ok(JSON.parse(JSON.stringify({ ...run, _trades: undefined })));
    }
    m = path.match(/^\/v1\/runs\/([^/]+)\/results$/);
    if (m) {
      base.calls.push({ method: 'GET', path: full });
      let rows = results[m[1]] ?? [];
      const status = query.get('status');
      const kind = query.get('product_kind');
      const q = (query.get('q') ?? '').toLowerCase();
      const book = query.get('book_id');
      rows = rows.filter(r => (!kind || r.product_kind === kind) && (!book || r.book_id === book));
      rows = rows.filter(r => !q || `${r.trade_name} ${r.trade_id} ${r.error?.code ?? ''}`.toLowerCase().includes(q));
      const totals = { priced: rows.filter(r => r.status === 'priced').length, refused: rows.filter(r => r.status === 'refused').length, failed: rows.filter(r => r.status === 'failed').length, timed_out: rows.filter(r => r.status === 'timed_out').length };
      if (status) rows = rows.filter(r => r.status === status);
      const sort = query.get('sort');
      if (sort) {
        const desc = sort.startsWith('-');
        const key = sort.replace(/^-/, '') as keyof RunResult;
        rows = [...rows].sort((a, b) => {
          const x = a[key] as number | string | null;
          const y = b[key] as number | string | null;
          if (x === y) return 0;
          if (x === null || x === undefined) return 1;
          if (y === null || y === undefined) return -1;
          return (x < y ? -1 : 1) * (desc ? -1 : 1);
        });
      }
      const limit = Number(query.get('limit') ?? 100);
      const offset = Number(query.get('offset') ?? 0);
      return ok({ items: rows.slice(offset, offset + limit), page: { limit, offset, has_more: offset + limit < rows.length, total: rows.length, total_exact: true }, totals });
    }
    m = path.match(/^\/v1\/runs\/([^/]+)\/summary$/);
    if (m) {
      base.calls.push({ method: 'GET', path: full });
      const run = runs.find(r => r.id === m![1]);
      return run ? ok(summary(run)) : fail(404, 'run_not_found', 'Run not found');
    }
    m = path.match(/^\/v1\/pricing-history\/([^/]+)$/);
    if (m) {
      base.calls.push({ method: 'GET', path: full });
      const row = state.history[m[1]];
      return row ? ok(row) : fail(404, 'not_found', 'Not found');
    }
    return null;
  }

  /** 422 `snapshot_incomplete` as the API words it, when the snapshot misses objects and the config does not allow it. */
  function incomplete(snapshotId: string, config: Record<string, unknown>): OrchestratorResult<never> | null {
    const cov = base.state.coverage[snapshotId];
    if (!cov || cov.complete || config.allow_partial) return null;
    const snap = base.state.snapshots.find(s => s.id === snapshotId);
    const missing = cov.missing_items ?? [];
    const hint = `Build a snapshot dated ${snap?.as_of ?? '?'} that includes them (POST /v1/market-snapshots with scope all), or set config.allow_partial to value the book anyway (those trades are refused with snapshot_missing_item).`;
    return fail(422, 'snapshot_incomplete', `Market snapshot '${snap?.name ?? snapshotId}' does not hold ${missing.length} market object(s) the book's trades read.`, [
      { field: 'market_snapshot_id', rule: 'snapshot_incomplete', market_snapshot_id: snapshotId, affected_positions: cov.positions - cov.covered, positions: cov.positions, missing_count: missing.length, hint },
      ...missing.map(x => ({ ...x })),
    ]);
  }

  function post(full: string, body: unknown): OrchestratorResult<unknown> | null {
    const { path } = split(full);
    const b = (body ?? {}) as Record<string, unknown>;
    const config = (b.config as Record<string, unknown>) ?? {};
    if (path === '/v1/runs') {
      base.calls.push({ method: 'POST', path: full, body });
      return incomplete(String(b.market_snapshot_id), config) ?? ok(makeRun(String(b.book_id), String(b.market_snapshot_id), config));
    }
    let m = path.match(/^\/v1\/books\/([^/]+):value$/);
    if (m) {
      base.calls.push({ method: 'POST', path: full, body });
      const snap = (b.market_snapshot_id as string) ?? base.state.snapshots[0]?.id;
      if (!snap) return fail(422, 'market_snapshot_required', 'No frozen snapshot');
      return incomplete(snap, config) ?? ok(makeRun(m[1], snap, config));
    }
    m = path.match(/^\/v1\/runs\/([^/]+):cancel$/);
    if (m) {
      base.calls.push({ method: 'POST', path: full, body });
      const run = runs.find(r => r.id === m![1]);
      if (!run) return fail(404, 'run_not_found', 'Run not found');
      if (run.status === 'queued') run.status = 'cancelled';
      else if (run.status === 'running') run.cancel_requested = true;
      else return fail(409, 'run_not_cancellable', 'The run has finished');
      return ok({ ...run });
    }
    m = path.match(/^\/v1\/runs\/([^/]+):rerun-failed$/);
    if (m) {
      base.calls.push({ method: 'POST', path: full, body });
      const run = runs.find(r => r.id === m![1]);
      if (!run) return fail(404, 'run_not_found', 'Run not found');
      if (run.status === 'queued' || run.status === 'running') return fail(409, 'run_not_finished', 'The run is still running');
      const bad = new Set(results[run.id].filter(r => r.status !== 'priced').map(r => r.trade_id));
      if (bad.size === 0) return fail(409, 'run_nothing_to_rerun', 'Every trade priced');
      const subset = state.trades.filter(t => bad.has(t.trade_id)).map(t => ({ ...t, status: 'priced' as const, error: undefined }));
      return ok(makeRun(run.book_id, run.market_snapshot_id, run.config as Record<string, unknown>, subset, run.id));
    }
    return null;
  }

  const verbs = {
    orchestratorGet: async (p: string) => get(p) ?? base.verbs.orchestratorGet(p),
    orchestratorPost: async (p: string, b: unknown) => post(p, b) ?? base.verbs.orchestratorPost(p, b),
    orchestratorPatch: base.verbs.orchestratorPatch,
    orchestratorDelete: base.verbs.orchestratorDelete,
    orchestratorDownload: async (p: string, filename: string): Promise<OrchestratorResult<void>> => {
      base.calls.push({ method: 'DOWNLOAD', path: p, body: filename });
      return ok(undefined);
    },
  };

  return { ...base, runState: state, verbs, snapshotIncomplete: incomplete };
}

export type FakeRunsApi = ReturnType<typeof createFakeRunsApi>;

/** `n` trades over two products and two books, the last `bad` refused (and the `timedOut` before them timed out). */
export function makeTrades(n: number, bad = 0, timedOut = 0): FakeRunTrade[] {
  return Array.from({ length: n }, (_, i) => {
    const refused = i >= n - bad;
    const late = !refused && i >= n - bad - timedOut;
    const swap = i % 2 === 0;
    return {
      product_kind: swap ? 'swaps_ir' : 'bonds_fixed',
      trade_id: `t${i}`,
      trade_name: `${swap ? 'IRS' : 'Bond'} ${String(i).padStart(4, '0')}`,
      currency: i % 3 === 0 ? 'USD' : 'EUR',
      npv: (i % 7) * 1000 - 2500,
      book_id: swap ? 'eur' : 'bonds',
      book_name: swap ? 'Example · EUR swaps' : 'Example · Bonds',
      ...(refused ? { status: 'refused' as const, error: { code: 'missing_required_fixing', message: `No EURIBOR_6M fixing for 2026-0${(i % 9) + 1}-01` } } : {}),
      ...(late ? { status: 'timed_out' as const, error: { code: 'engine_timeout', message: 'The engine did not answer within 330 s.' } } : {}),
    };
  });
}
