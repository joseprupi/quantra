// An in-memory stand-in for the stored-trade-block routes and sensitivity
// runs, on top of the runs fake, shaped as the backend contract
// (`ops/pb/contract_trade_blocks.md` of `feat/trade-blocks`) describes:
//   GET  /v1/books/{id}/trade-blocks, POST …:build → a block_build run;
//   POST /v1/runs {kind: sensitivity, sensitivity: {...}} → a sensitivity run
//   (422 `sensitivity_too_many_scenarios` above `maxScenarios`);
//   POST /v1/runs/sensitivity-preview → curves used, scenario count, limit;
//   GET  /v1/runs/{id}/sensitivities[?group_by,curve_id,trade_id,q,sort,limit,offset],
//        /sensitivities/summary, /sensitivities/export.csv.
// A sensitivity run advances like a valuation run (by `runState.step` per
// poll); its deltas are fixed per (curve quote, trade).
import type { OrchestratorResult } from '../lib/api/types';
import type { RunResponse } from '../lib/api/runs';
import type { BookBlockStatus } from '../lib/api/tradeBlocks';
import type { SensitivityRow, SensitivityScenario, SensitivitySummary } from '../lib/api/sensitivities';
import { createFakeRunsApi } from './fakeRunsApi';

const ok = <T,>(data: T): OrchestratorResult<T> => ({ ok: true, data, duration_ms: 1, requestId: 'req-1' });
const fail = (httpStatus: number, code: string, error: string, details?: Array<Record<string, unknown>>): OrchestratorResult<never> => ({
  ok: false,
  httpStatus,
  envelope: { code, error, request_id: 'req-err', ...(details ? { details } : {}) },
  duration_ms: 1,
});
const T0 = '2026-11-20T10:00:00Z';

export interface FakeCurve {
  id: string;
  name: string;
  currency: string;
  pillars: string[];
  /** A pillar index whose quote is linked and refused (`quote_not_bumpable`). */
  refused?: number[];
}

export interface FakeSensTrade {
  trade_id: string;
  trade_name: string;
  product_kind: string;
  book_id: string;
  book_name: string;
  currency: string;
  /** Delta per curve id and pillar index. */
  deltas: Record<string, number[]>;
}

export function createFakeSensitivityApi() {
  const runs = createFakeRunsApi();
  const sens = {
    curves: [] as FakeCurve[],
    sensTrades: [] as FakeSensTrade[],
    maxScenarios: 500,
    blocks: {} as Record<string, BookBlockStatus>,
    /** `timing.blocks` put on every new valuation / sensitivity run (null: absent). */
    blockTiming: { mode: 'store', from_store: 38, built: 2, written: 2, trades_loaded: 2, read_s: 0.42, assembly_s: 0.13 } as Record<string, unknown> | null,
    /** `unsupported` of the summary (trades a curve bump cannot reach, per product). */
    unsupported: {} as Record<string, number>,
    /** Run id → sensitivity settings. */
    settings: {} as Record<string, { bump_bp: number; mode: 'per_quote' | 'parallel'; curve_ids: string[] | null }>,
  };
  const base = runs.verbs;
  const calls = runs.calls;
  let seq = 100;

  const split = (full: string) => {
    const [path, qs] = full.split('?');
    return { path, query: new URLSearchParams(qs ?? '') };
  };

  const usedCurves = (runId: string) => {
    const ids = sens.settings[runId]?.curve_ids;
    return sens.curves.filter(c => !ids || ids.includes(c.id));
  };

  /** (curve, pillar, trade) → delta, for the scenarios finished so far (all when the run is done). */
  function cells(runId: string) {
    const s = sens.settings[runId];
    const run = runs.runState.runs.find(r => r.id === runId);
    if (!s || !run) return [];
    const finished = run.status === 'done' || run.status === 'cancelled' ? 1 : run.progress.total ? run.progress.done / run.progress.total : 0;
    const out: Array<{ curve: FakeCurve; pillar: number | null; trade: FakeSensTrade; delta: number }> = [];
    for (const curve of usedCurves(runId)) {
      const scen = s.mode === 'parallel' ? [null] : curve.pillars.map((_, i) => i);
      scen.forEach((p, k) => {
        if (k / Math.max(1, scen.length) >= finished && finished < 1) return;
        if (p !== null && curve.refused?.includes(p)) return;
        for (const t of sens.sensTrades) {
          const d = t.deltas[curve.id];
          if (!d) continue;
          const v = p === null ? d.reduce((a, b) => a + b, 0) : d[p];
          if (v === undefined || v === 0) continue;
          out.push({ curve, pillar: p, trade: t, delta: v * s.bump_bp });
        }
      });
    }
    return out;
  }

  function group(runId: string, by: string, curveId: string | null, tradeId: string | null = null): SensitivityRow[] {
    const rows = new Map<string, SensitivityRow>();
    for (const c of cells(runId)) {
      if (curveId && c.curve.id !== curveId) continue;
      if (tradeId && c.trade.trade_id !== tradeId) continue;
      let key: string;
      let row: SensitivityRow;
      const blank = { curve_id: null, curve_name: null, pillar: null, quote_index: null, quote_label: null, trade_id: null, trade_name: null, product_kind: null, book_id: null, book_name: null, key: null, name: null };
      if (by === 'pillar') {
        key = `${c.curve.id}:${c.pillar}:${c.trade.currency}`;
        const label = c.pillar === null ? null : c.curve.pillars[c.pillar];
        row = { ...blank, key: `${c.curve.id}:${c.pillar}`, name: `${c.curve.name} ${label ?? ''}`.trim(), curve_id: c.curve.id, curve_name: c.curve.name, pillar: label, quote_index: c.pillar, quote_label: label ? `OIS ${label}` : null, currency: c.trade.currency, delta: 0, trades: 0 };
      } else if (by === 'curve') {
        key = `${c.curve.id}:${c.trade.currency}`;
        row = { ...blank, key: c.curve.id, name: c.curve.name, curve_id: c.curve.id, curve_name: c.curve.name, currency: c.trade.currency, delta: 0, trades: 0 };
      } else if (by === 'trade') {
        key = `${c.trade.trade_id}:${c.trade.currency}`;
        row = { ...blank, key: c.trade.trade_id, name: c.trade.trade_name, trade_id: c.trade.trade_id, trade_name: c.trade.trade_name, product_kind: c.trade.product_kind, book_id: c.trade.book_id, book_name: c.trade.book_name, currency: c.trade.currency, delta: 0, trades: 0 };
      } else if (by === 'sub_book') {
        key = `${c.trade.book_id}:${c.trade.currency}`;
        row = { ...blank, key: c.trade.book_id, name: c.trade.book_name, book_id: c.trade.book_id, book_name: c.trade.book_name, currency: c.trade.currency, delta: 0, trades: 0 };
      } else if (by === 'product') {
        key = `${c.trade.product_kind}:${c.trade.currency}`;
        row = { ...blank, key: c.trade.product_kind, name: c.trade.product_kind, product_kind: c.trade.product_kind, currency: c.trade.currency, delta: 0, trades: 0 };
      } else {
        key = c.trade.currency;
        row = { ...blank, key: c.trade.currency, name: c.trade.currency, currency: c.trade.currency, delta: 0, trades: 0 };
      }
      const r = rows.get(key) ?? row;
      r.delta += c.delta;
      r.trades += 1;
      rows.set(key, r);
    }
    return [...rows.values()];
  }

  function summary(run: RunResponse): SensitivitySummary {
    const s = sens.settings[run.id];
    const curves = usedCurves(run.id);
    const scenarioList: SensitivityScenario[] = curves.flatMap((c): SensitivityScenario[] =>
      s.mode === 'parallel'
        ? [{ scenario: 0, curve_id: c.id, curve_name: c.name, quote_index: null, quote_label: null, pillar: null, method: 'patched' as const, trades: 1, code: null, message: null }]
        : c.pillars.map((p, i) => {
            const refused = c.refused?.includes(i);
            return {
              scenario: i,
              curve_id: c.id,
              curve_name: c.name,
              quote_index: i,
              quote_label: `OIS ${p}`,
              pillar: p,
              method: refused ? ('refused' as const) : i === 1 ? ('rebuilt' as const) : ('patched' as const),
              trades: refused ? 0 : 1,
              code: refused ? 'quote_not_bumpable' : null,
              message: refused ? `Quote OIS ${p} of ${c.name} is linked through a transform: it cannot be bumped.` : null,
            };
          }),
    );
    const byCurve = group(run.id, 'curve', null);
    const npv: Record<string, number> = {};
    for (const t of sens.sensTrades) npv[t.currency] = (npv[t.currency] ?? 0) + 1000;
    return {
      run_id: run.id,
      status: run.status,
      bump_bp: s.bump_bp,
      mode: s.mode,
      base_npv_by_currency: npv,
      base_counts: { priced: sens.sensTrades.length, refused: 1, failed: 0, timed_out: 0 },
      curves: byCurve.map(r => ({ curve_id: r.curve_id!, curve_name: r.curve_name, currency: r.currency, quotes: sens.curves.find(c => c.id === r.curve_id)!.pillars.length, parallel_sum: r.delta, trades: r.trades })),
      scenarios: {
        total: scenarioList.length,
        patched: scenarioList.filter(x => x.method === 'patched').length,
        rebuilt: scenarioList.filter(x => x.method === 'rebuilt').length,
        refused: scenarioList.filter(x => x.method === 'refused').length,
      },
      scenario_list: scenarioList,
      unsupported: sens.unsupported,
      timing: { ours_s: 0.21, engine_s: 3.4, decode_s: 1.2, prep_s: 0.5 },
    };
  }

  function makeKindRun(kind: 'sensitivity' | 'block_build', bookId: string, snapshotId: string, total: number): RunResponse {
    const id = `${kind === 'sensitivity' ? 'sens' : 'blk'}-${++seq}`;
    const book = runs.state.books.find(b => b.id === bookId);
    const snap = runs.state.snapshots.find(s => s.id === snapshotId);
    const run: RunResponse = {
      id,
      kind,
      book_id: bookId,
      book_name: book?.name ?? null,
      market_snapshot_id: snapshotId,
      market_snapshot_name: snap?.name ?? null,
      as_of: snap?.as_of ?? '2026-11-19',
      config: { include_sub_books: true, batch_size: 250, include_flows: false },
      status: 'queued',
      progress: { total, done: 0, priced: 0, refused: 0, failed: 0, timed_out: 0 },
      timing: { queued_at: T0 },
      engine_version: '0.17.3',
      platform_version: '0.11.2',
      created_by: 'dev-user',
      manifest: {},
      source_run_id: null,
      created_at: T0,
      updated_at: T0,
    } as RunResponse;
    runs.runState.runs.unshift(run);
    runs.runState.results[id] = [];
    return run;
  }

  /** Move a sensitivity / block_build run on by `step` per poll (the valuation fake handles the others). */
  function advanceKind(run: RunResponse) {
    if (run.status === 'queued') {
      run.status = 'running';
      run.timing = { ...run.timing, started_at: T0 };
      return;
    }
    if (run.status !== 'running') return;
    const done = run.cancel_requested ? run.progress.done : Math.min(run.progress.total, run.progress.done + runs.runState.step);
    run.progress = { ...run.progress, done, priced: run.kind === 'block_build' ? 0 : done };
    if (run.cancel_requested) {
      run.status = 'cancelled';
      run.timing = { ...run.timing, finished_at: T0 };
    } else if (done >= run.progress.total) {
      run.status = 'done';
      run.timing = {
        ...run.timing,
        finished_at: T0,
        wall_ms: 4200,
        engine_requests: 12,
        blocks: run.kind === 'block_build' ? { mode: 'store', from_store: 0, built: run.progress.total, written: run.progress.total, trades_loaded: run.progress.total, read_s: 0.05, assembly_s: 0, build_s: 1.1, write_s: 0.2 } : sens.blockTiming ?? undefined,
        ...(run.kind === 'sensitivity' ? { sensitivity: { ours_s: 0.21, engine_s: 3.4, decode_s: 1.2, prep_s: 0.5 } } : {}),
      } as RunResponse['timing'];
      if (run.kind === 'block_build') {
        const st = sens.blocks[run.book_id];
        if (st) sens.blocks[run.book_id] = { ...st, current: st.trades, stale: 0, missing: 0, last_built_at: T0 };
      }
    }
  }

  function get(full: string): OrchestratorResult<unknown> | null {
    const { path, query } = split(full);
    let m = path.match(/^\/v1\/books\/([^/]+)\/trade-blocks$/);
    if (m) {
      calls.push({ method: 'GET', path: full });
      const st = sens.blocks[m[1]];
      return st ? ok(st) : fail(404, 'book_not_found', 'Book not found');
    }
    m = path.match(/^\/v1\/runs\/([^/]+)$/);
    if (m) {
      const run = runs.runState.runs.find(r => r.id === m![1]);
      if (run && (run.kind === 'sensitivity' || run.kind === 'block_build')) {
        calls.push({ method: 'GET', path: full });
        advanceKind(run);
        return ok(JSON.parse(JSON.stringify({ ...run, sensitivity: sens.settings[run.id] ?? null })));
      }
      return null;
    }
    if (path === '/v1/runs') {
      calls.push({ method: 'GET', path: full });
      const kind = query.get('kind') ?? 'valuation';
      let rows = runs.runState.runs.filter(r => kind === 'all' || (r.kind ?? 'valuation') === kind);
      if (query.get('book_id')) rows = rows.filter(r => r.book_id === query.get('book_id'));
      if (query.get('status')) rows = rows.filter(r => r.status === query.get('status'));
      const limit = Number(query.get('limit') ?? 50);
      const offset = Number(query.get('offset') ?? 0);
      return ok({ items: rows.slice(offset, offset + limit), page: { limit, offset, has_more: offset + limit < rows.length } });
    }
    m = path.match(/^\/v1\/runs\/([^/]+)\/sensitivities\/summary$/);
    if (m) {
      calls.push({ method: 'GET', path: full });
      const run = runs.runState.runs.find(r => r.id === m![1]);
      if (!run) return fail(404, 'run_not_found', 'Run not found');
      if (run.kind !== 'sensitivity') return fail(409, 'run_not_sensitivity', 'Not a sensitivity run');
      return ok(summary(run));
    }
    m = path.match(/^\/v1\/runs\/([^/]+)\/sensitivities$/);
    if (m) {
      calls.push({ method: 'GET', path: full });
      const run = runs.runState.runs.find(r => r.id === m![1]);
      if (!run) return fail(404, 'run_not_found', 'Run not found');
      const by = query.get('group_by') ?? 'pillar';
      let rows = group(run.id, by, query.get('curve_id'), query.get('trade_id'));
      const q = (query.get('q') ?? '').toLowerCase();
      if (q) rows = rows.filter(r => `${r.curve_name ?? ''} ${r.trade_name ?? ''} ${r.book_name ?? ''}`.toLowerCase().includes(q));
      const sort = query.get('sort') ?? (by === 'trade' ? '-abs_delta' : null);
      if (sort) {
        const desc = sort.startsWith('-');
        const key = sort.replace(/^-/, '');
        const val = (r: SensitivityRow): number | string => (key === 'abs_delta' ? Math.abs(r.delta) : key === 'name' ? (r.trade_name ?? r.curve_name ?? r.name ?? '') : ((r as unknown as Record<string, number | string>)[key] ?? ''));
        rows = [...rows].sort((a, b) => {
          const x = val(a);
          const y = val(b);
          return (x < y ? -1 : x > y ? 1 : 0) * (desc ? -1 : 1);
        });
      }
      const limit = Number(query.get('limit') ?? 100);
      const offset = Number(query.get('offset') ?? 0);
      const s = sens.settings[run.id];
      return ok({ group_by: by, bump_bp: s?.bump_bp ?? 1, mode: s?.mode ?? 'per_quote', items: rows.slice(offset, offset + limit), page: { limit, offset, has_more: offset + limit < rows.length, total: rows.length, total_exact: true } });
    }
    return null;
  }

  function post(full: string, body: unknown): OrchestratorResult<unknown> | null {
    const { path } = split(full);
    const b = (body ?? {}) as Record<string, unknown>;
    const m = path.match(/^\/v1\/books\/([^/]+)\/trade-blocks:build$/);
    if (m) {
      calls.push({ method: 'POST', path: full, body });
      const st = sens.blocks[m[1]];
      if (!st) return fail(404, 'book_not_found', 'Book not found');
      const snap = (b.market_snapshot_id as string) ?? runs.state.snapshots[runs.state.snapshots.length - 1]?.id;
      const run = makeKindRun('block_build', m[1], snap, st.trades);
      return ok({ run_id: run.id, status: run.status, market_snapshot_id: snap });
    }
    if (path === '/v1/runs/sensitivity-preview') {
      calls.push({ method: 'POST', path: full, body });
      if (!sens.blocks[String(b.book_id)] && !runs.state.books.some(x => x.id === b.book_id)) return fail(404, 'book_not_found', 'Book not found');
      const s = (b.sensitivity ?? {}) as { bump_bp?: number; mode?: 'per_quote' | 'parallel'; curve_ids?: string[] | null };
      const mode = s.mode ?? 'per_quote';
      const ids = s.curve_ids ?? null;
      const curves = [...sens.curves]
        .sort((x, y) => x.name.localeCompare(y.name))
        .map(c => {
          const selected = !ids || ids.includes(c.id);
          const refused = c.refused?.length ?? 0;
          const positions = sens.sensTrades.filter(t => t.deltas[c.id]).length;
          return { curve_id: c.id, curve_name: c.name, currency: c.currency, points: c.pillars.length, bumpable: c.pillars.length - refused, refused, positions, selected, scenarios: selected ? (mode === 'parallel' ? 1 : c.pillars.length) : 0 };
        });
      const chosen = curves.filter(c => c.selected);
      const scenarios = chosen.reduce((a, c) => a + c.scenarios, 0);
      const refused = mode === 'parallel' ? 0 : chosen.reduce((a, c) => a + c.refused, 0);
      const snap = (b.market_snapshot_id as string) ?? runs.state.snapshots[runs.state.snapshots.length - 1]?.id;
      return ok({ book_id: b.book_id, market_snapshot_id: snap, bump_bp: s.bump_bp ?? 1, mode, curves, scenarios, refused, limit: sens.maxScenarios, within_limit: scenarios <= sens.maxScenarios });
    }
    if (path === '/v1/runs' && b.kind === 'sensitivity') {
      calls.push({ method: 'POST', path: full, body });
      const config = (b.config as Record<string, unknown>) ?? {};
      const refused = runs.snapshotIncomplete(String(b.market_snapshot_id), config);
      if (refused) return refused;
      const s = (b.sensitivity ?? {}) as { bump_bp?: number; mode?: 'per_quote' | 'parallel'; curve_ids?: string[] | null };
      const settings = { bump_bp: s.bump_bp ?? 1, mode: s.mode ?? 'per_quote', curve_ids: s.curve_ids ?? null };
      const curves = sens.curves.filter(c => !settings.curve_ids || settings.curve_ids.includes(c.id));
      const scenarios = settings.mode === 'parallel' ? curves.length : curves.reduce((a, c) => a + c.pillars.length, 0);
      if (scenarios > sens.maxScenarios) {
        return fail(422, 'sensitivity_too_many_scenarios', `The run would have ${scenarios} scenarios; the limit is ${sens.maxScenarios}.`, [
          { field: 'sensitivity', rule: 'max_scenarios', scenarios, limit: sens.maxScenarios, curves: curves.length },
        ]);
      }
      const run = makeKindRun('sensitivity', String(b.book_id), String(b.market_snapshot_id), sens.sensTrades.length);
      sens.settings[run.id] = settings;
      return ok({ ...run, sensitivity: settings });
    }
    return null;
  }

  const verbs = {
    ...base,
    orchestratorGet: async (p: string) => get(p) ?? base.orchestratorGet(p),
    orchestratorPost: async (p: string, b: unknown) => post(p, b) ?? base.orchestratorPost(p, b),
  };

  return { ...runs, verbs, sens };
}

export type FakeSensitivityApi = ReturnType<typeof createFakeSensitivityApi>;

/** Two curves (EUR 4 pillars, USD 3 pillars with one refused quote) and 6 trades over two sub-books. */
export function seedSensitivity(api: FakeSensitivityApi) {
  api.sens.curves.push(
    { id: 'c-eur', name: 'EUR ESTR (books)', currency: 'EUR', pillars: ['10Y', '1Y', '6M', '2Y'] },
    { id: 'c-usd', name: 'USD SOFR (books)', currency: 'USD', pillars: ['1Y', '5Y', '3M'], refused: [2] },
  );
  for (let i = 0; i < 6; i++) {
    const eur = i % 2 === 0;
    api.sens.sensTrades.push({
      trade_id: `t${i}`,
      trade_name: `${eur ? 'IRS EUR' : 'IRS USD'} ${String(i).padStart(4, '0')}`,
      product_kind: 'swaps_ir',
      book_id: eur ? 'eur' : 'bonds',
      book_name: eur ? 'Example · EUR swaps' : 'Example · Bonds',
      currency: eur ? 'EUR' : 'USD',
      deltas: eur ? { 'c-eur': [-400 * (i + 1), -10 * (i + 1), 2, -100 * (i + 1)] } : { 'c-usd': [-50 * i, -300 * i, 5], 'c-eur': [0, 0, 0, -7] },
    });
  }
}
