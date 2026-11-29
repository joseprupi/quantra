// An in-memory stand-in for the P&L report routes on top of the runs fake:
// POST /v1/pnl-reports (runs or snapshots), the list, one report (advancing
// one stage per GET: runs → roll → done, so a page that polls drives it),
// the paged lines (filters / sort / totals), CSV, delete, and the passes
// (`/v1/runs?pnl_report_id=`). A done report gets the summary of
// `makeSummary`, which adds up the way the runner's does.
import type { OrchestratorResult } from '../lib/api/types';
import type { LineStatus, PnlLine, PnlReport } from '../lib/api/pnl';
import type { RunResponse } from '../lib/api/runs';
import { createFakeRunsApi } from './fakeRunsApi';

const ok = <T,>(data: T): OrchestratorResult<T> => ({ ok: true, data, duration_ms: 1, requestId: 'req-1' });
const fail = (httpStatus: number, code: string, error: string, details?: unknown): OrchestratorResult<never> => ({
  ok: false,
  httpStatus,
  envelope: { code, error, request_id: 'req-err', ...(details ? { details } : {}) } as never,
  duration_ms: 1,
});
const T0 = '2026-11-21T10:00:00Z';

/** `n` lines: mostly common and explained, then new / removed / amended / residual / excluded; EUR and USD. */
export function makeLines(reportId: string, n = 30): PnlLine[] {
  return Array.from({ length: n }, (_, i) => {
    const category = i === n - 1 ? 'new' : i === n - 2 ? 'removed' : i === n - 3 ? 'amended' : 'common';
    const status: LineStatus = i === n - 4 ? 'residual' : i === n - 5 || i === n - 6 ? 'excluded' : 'ok';
    const currency = i % 3 === 0 ? 'USD' : 'EUR';
    const fx = currency === 'USD' ? 0.9 : 1;
    const npvA = category === 'new' ? null : 100_000 + i * 1000;
    const explained = status === 'ok' && category === 'common';
    // Bonds (even rows) pay a coupon of 40 between the dates on every 4th row: it is in the carry and leaves the value.
    const cash = category === 'common' && status !== 'excluded' ? (i % 2 === 0 && i % 4 === 0 ? 40 : 0) : null;
    const roll = explained ? 10 * (i % 4) - 5 : null;
    const carry = roll === null ? null : roll + (cash ?? 0);
    const market = explained ? -100 * (i % 5) + 50 : null;
    let npvB: number | null = npvA === null ? 5_000 : category === 'removed' ? null : npvA + (roll ?? 0) + (market ?? 0) + (category === 'amended' ? 700 : status === 'residual' ? 33 : 0);
    if (status === 'excluded') npvB = null;
    const pnl = status === 'excluded' ? null : (npvB ?? 0) - (npvA ?? 0) + (cash ?? 0);
    return {
      report_id: reportId,
      seq: i,
      category,
      status,
      position_a_id: category === 'new' ? null : `pa${i}`,
      position_b_id: category === 'removed' ? null : `pb${i}`,
      book_id: i % 2 ? 'eur' : 'bonds',
      book_name: i % 2 ? 'Example · EUR swaps' : 'Example · Bonds',
      product_kind: i % 2 ? 'swaps_ir' : 'bonds_fixed',
      trade_id: `t${i}`,
      priced_trade_id: `t${i}`,
      trade_name: `${i % 2 ? 'IRS' : 'Bond'} ${String(i).padStart(3, '0')}`,
      counterparty: i % 3 === 1 ? 'Kestrel Markets' : 'Yarrow Holdings',
      currency,
      quantity_a: 1,
      quantity_b: 1,
      npv_a: npvA,
      npv_b: npvB,
      npv_roll: roll !== null && npvA !== null ? npvA + roll : null,
      pnl,
      carry,
      market,
      cash,
      residual: status === 'residual' ? pnl : status === 'ok' ? 0 : null,
      fx_rate: fx,
      fx_missing: false,
      pnl_reporting: pnl === null ? null : pnl * fx,
      carry_reporting: carry === null ? null : carry * fx,
      market_reporting: market === null ? null : market * fx,
      cash_reporting: cash === null ? null : cash * fx,
      residual_reporting: null,
      factors: null,
      driver: status === 'excluded' ? null : status === 'residual' ? 'residual' : category !== 'common' ? category : Math.abs(carry ?? 0) >= Math.abs(market ?? 0) ? 'carry' : 'market',
      error:
        status === 'excluded'
          ? { code: 'snapshot_missing_item', side: 'B', message: 'Market snapshot does not hold index Euribor 6M.' }
          : status === 'residual'
            ? { code: 'missing_required_fixing', side: 'roll', message: 'No EURIBOR_6M fixing for 2026-11-20.' }
            : category === 'amended'
              ? { code: 'trade_amended', message: 'version 1 → 2' }
              : null,
      pricing_history_a_id: null,
      pricing_history_b_id: null,
    } as PnlLine;
  });
}

const LEG_KEYS = ['carry', 'market', 'new', 'removed', 'amended', 'residual', 'unpriced', 'cash'] as const;

/** The summary of a done report from its lines (the runner's arithmetic, simplified). */
export function makeSummary(lines: PnlLine[], opts: { reporting?: string; fx?: Record<string, number | undefined>; factors?: Array<{ key: string; name: string; share: number }> } = {}) {
  const reporting = opts.reporting ?? 'EUR';
  const fx = opts.fx ?? { EUR: 1, USD: 0.9 };
  const legs = (l: PnlLine) => {
    const out = Object.fromEntries(LEG_KEYS.map(k => [k, 0])) as Record<(typeof LEG_KEYS)[number], number>;
    if (l.status === 'excluded') {
      out.unpriced = (l.npv_b ?? 0) - (l.npv_a ?? 0);
      return out;
    }
    out.cash = l.cash ?? 0;
    if (l.category !== 'common') out[l.category as 'new' | 'removed' | 'amended'] = l.pnl ?? 0;
    else if (l.status === 'residual') out.residual = l.pnl ?? 0;
    else {
      out.carry = l.carry ?? 0;
      out.market = l.market ?? 0;
    }
    return out;
  };
  const byCcy: Record<string, Record<string, number>> = {};
  const rep: Record<string, number> = { npv_a: 0, npv_b: 0, pnl: 0, ...Object.fromEntries(LEG_KEYS.map(k => [k, 0])) };
  let missing = 0;
  for (const l of lines) {
    const c = l.currency ?? '?';
    const v = { npv_a: l.npv_a ?? 0, npv_b: l.npv_b ?? 0, pnl: l.status === 'excluded' ? 0 : (l.pnl ?? 0), ...legs(l) };
    byCcy[c] ??= { npv_a: 0, npv_b: 0, pnl: 0, ...Object.fromEntries(LEG_KEYS.map(k => [k, 0])) };
    for (const [k, x] of Object.entries(v)) byCcy[c][k] += x;
    const rate = fx[c];
    if (rate === undefined) missing += 1;
    else for (const [k, x] of Object.entries(v)) rep[k] += x * rate;
  }
  const has = missing === 0;
  const factors = (opts.factors ?? []).map(f => ({ key: f.key, kind: 'curve', id: f.key.split(':')[1] ?? f.key, name: f.name, change: 'changed', version_a: 1, version_b: 2, quotes_moved: 3, pnl: has ? rep.market * f.share : null }));
  const cross = has && factors.length ? rep.market - factors.reduce((s, f) => s + (f.pnl ?? 0), 0) : null;
  const waterfall = has
    ? [
        { step: 'npv_a', value: rep.npv_a },
        { step: 'carry', value: rep.carry },
        ...(factors.length ? [...factors.map(f => ({ step: `factor:${f.key}`, value: f.pnl })), { step: 'cross_term', value: cross }] : [{ step: 'market', value: rep.market }]),
        ...['new', 'removed', 'amended', 'residual'].map(k => ({ step: k, value: rep[k] })),
        { step: 'cash_settled', value: -rep.cash },
        { step: 'unpriced', value: rep.unpriced },
        { step: 'npv_b', value: rep.npv_b },
      ]
    : null;
  const bucket = (key: (l: PnlLine) => string | null, name?: (l: PnlLine) => string | null) => {
    const map = new Map<string | null, PnlLine[]>();
    for (const l of lines) map.set(key(l), [...(map.get(key(l)) ?? []), l]);
    return [...map.entries()].map(([k, ls]) => {
      const sub = makeSummaryTotals(ls, fx);
      return {
        key: k,
        name: name ? name(ls[0]) : null,
        count: ls.length,
        ok: ls.filter(l => l.status === 'ok').length,
        residual_count: ls.filter(l => l.status === 'residual').length,
        excluded: ls.filter(l => l.status === 'excluded').length,
        pnl_reporting: sub.missing ? null : sub.rep.pnl,
        legs_reporting: sub.missing ? null : Object.fromEntries(LEG_KEYS.map(x => [x, sub.rep[x]])),
        pnl_by_currency: sub.byCcy,
        fx_missing: sub.missing,
      };
    });
  };
  function makeSummaryTotals(ls: PnlLine[], rates: Record<string, number | undefined>) {
    const r: Record<string, number> = { pnl: 0, ...Object.fromEntries(LEG_KEYS.map(k => [k, 0])) };
    const byCcy: Record<string, number> = {};
    let miss = 0;
    for (const l of ls) {
      const p = l.status === 'excluded' ? 0 : (l.pnl ?? 0);
      byCcy[l.currency ?? '?'] = (byCcy[l.currency ?? '?'] ?? 0) + p;
      const rate = rates[l.currency ?? '?'];
      if (rate === undefined) {
        miss += 1;
        continue;
      }
      r.pnl += p * rate;
      for (const [k, x] of Object.entries(legs(l))) r[k] += x * rate;
    }
    return { rep: r, byCcy, missing: miss };
  }
  const explained = lines.filter(l => l.status !== 'excluded').sort((a, b) => Math.abs(b.pnl ?? 0) - Math.abs(a.pnl ?? 0));
  const refused = lines.filter(l => l.status !== 'ok');
  return {
    reporting_currency: reporting,
    fx_missing: !has,
    fx_missing_currencies: [...new Set(lines.map(l => l.currency ?? '?').filter(c => fx[c] === undefined))].sort(),
    totals: { npv_a: has ? rep.npv_a : null, npv_b: has ? rep.npv_b : null, pnl: has ? rep.pnl : null, by_currency: byCcy },
    explain: {
      currency: has ? reporting : null,
      npv_a: has ? rep.npv_a : null,
      npv_b: has ? rep.npv_b : null,
      pnl: has ? rep.pnl : null,
      ...Object.fromEntries(LEG_KEYS.map(k => [k, has ? rep[k] : null])),
      factors,
      cross_term: cross,
      factor_lines_missing: 0,
    },
    waterfall,
    counts: {
      lines: lines.length,
      common: lines.filter(l => l.category === 'common').length,
      new: lines.filter(l => l.category === 'new').length,
      removed: lines.filter(l => l.category === 'removed').length,
      amended: lines.filter(l => l.category === 'amended').length,
      ok: lines.filter(l => l.status === 'ok').length,
      residual: lines.filter(l => l.status === 'residual').length,
      excluded: lines.filter(l => l.status === 'excluded').length,
      fx_missing: missing,
      cash_not_available: 0,
    },
    breakdowns: {
      by_book: bucket(
        l => l.book_id ?? null,
        l => l.book_name ?? null,
      ),
      by_product: bucket(l => l.product_kind),
      by_currency: bucket(l => l.currency ?? null),
      by_counterparty: bucket(
        l => l.counterparty ?? null,
        l => l.counterparty ?? null,
      ),
    },
    top_movers: explained.slice(0, 20),
    top_refused: refused.slice(0, 10),
  };
}

export function createFakePnlApi() {
  const base = createFakeRunsApi();
  const reports: PnlReport[] = [];
  const lines: Record<string, PnlLine[]> = {};
  const pnl = {
    reports,
    lines,
    /** Lines a new report gets (default: 30 from `makeLines`). */
    lineCount: 30,
    /** FX to the reporting currency for new reports (a missing currency → fx_missing). */
    fx: { EUR: 1, USD: 0.9 } as Record<string, number | undefined>,
    /** Changed objects (factor split); more than 20 → 422. */
    factors: [
      { key: 'curve:c-eur', name: 'Example · EUR ESTR discount', share: 0.8 },
      { key: 'curve:c-usd', name: 'USD Treasury', share: 0.15 },
    ],
    /** Passes created for each report (the roll, then the factors). */
    passes: {} as Record<string, RunResponse[]>,
  };
  let seq = 0;
  const split = (full: string) => {
    const [path, qs] = full.split('?');
    return { path, query: new URLSearchParams(qs ?? '') };
  };
  const runOf = (id: string) => base.runState.runs.find(r => r.id === id);

  function makeReport(b: Record<string, unknown>): OrchestratorResult<PnlReport> {
    const bookId = String(b.book_id);
    const book = base.state.books.find(x => x.id === bookId);
    if (!book) return fail(404, 'book_not_found', 'Book not found');
    let runA: RunResponse | undefined;
    let runB: RunResponse | undefined;
    if (b.run_a_id) {
      runA = runOf(String(b.run_a_id));
      runB = runOf(String(b.run_b_id));
      if (!runA || !runB) return fail(404, 'run_not_found', 'Run not found');
      if (runA.id === runB.id) return fail(422, 'pnl_runs_not_comparable', 'The same run twice', [{ rule: 'same_run' }]);
      if (runA.as_of > runB.as_of) return fail(422, 'pnl_runs_not_comparable', 'Run A is dated after run B', [{ rule: 'a_after_b' }]);
    }
    if (b.explain_by_factor && pnl.factors.length > 20) return fail(422, 'pnl_too_many_factors', `${pnl.factors.length} changed objects (at most 20)`, [{ count: pnl.factors.length }]);
    const id = `pnl-${++seq}`;
    const r: PnlReport = {
      id,
      book_id: bookId,
      book_name: book.name,
      run_a_id: runA?.id ?? `run-a-${seq}`,
      run_b_id: runB?.id ?? `run-b-${seq}`,
      snapshot_a_id: String(runA?.market_snapshot_id ?? b.snapshot_a_id),
      snapshot_b_id: String(runB?.market_snapshot_id ?? b.snapshot_b_id),
      as_of_a: runA?.as_of ?? base.state.snapshots.find(s => s.id === b.snapshot_a_id)?.as_of ?? '2026-11-18',
      as_of_b: runB?.as_of ?? base.state.snapshots.find(s => s.id === b.snapshot_b_id)?.as_of ?? '2026-11-19',
      explain_by_factor: !!b.explain_by_factor,
      status: 'queued',
      progress: { stage: 'runs', runs: { a: { id: 'a', status: 'done' }, b: { id: 'b', status: 'queued' } }, roll: null },
      roll_run_id: null,
      factor_runs: [],
      reporting_currency: book.currency,
      context: {},
      timing: { queued_at: T0 },
      created_by: 'dev-user',
      created_at: T0,
      updated_at: T0,
    };
    reports.unshift(r);
    return ok(JSON.parse(JSON.stringify(r)));
  }

  function advance(r: PnlReport) {
    if (r.status === 'queued') {
      r.status = 'running';
      r.progress = { stage: 'runs', runs: { a: { id: r.run_a_id, status: 'done' }, b: { id: r.run_b_id, status: 'running', progress: { done: 10, total: 30 } } }, roll: null };
      return;
    }
    if (r.status !== 'running') return;
    if (r.progress.stage === 'runs') {
      r.progress = { stage: 'roll', runs: { a: { id: r.run_a_id, status: 'done' }, b: { id: r.run_b_id, status: 'done' } }, roll: { done: 12, total: 24, passes: r.explain_by_factor ? 3 : 1, status: 'running' } };
      r.roll_run_id = `roll-${r.id}`;
      return;
    }
    const ls = makeLines(r.id, pnl.lineCount);
    lines[r.id] = ls;
    const factors = r.explain_by_factor ? pnl.factors : [];
    Object.assign(r, makeSummary(ls, { reporting: r.reporting_currency ?? 'EUR', fx: pnl.fx, factors }));
    r.status = 'done';
    r.progress = { stage: 'finished', runs: { a: { id: r.run_a_id, status: 'done' }, b: { id: r.run_b_id, status: 'done' } }, roll: { done: 24, total: 24, passes: 1, status: 'done' }, lines: ls.length };
    r.factor_runs = factors.map((f, i) => ({ key: f.key, id: f.key.split(':')[1], kind: 'curve', name: f.name, change: 'changed', run_id: `factor-${r.id}-${i}` }));
    r.timing = { queued_at: T0, started_at: T0, finished_at: T0, wall_ms: 4200, roll_wall_ms: 1500, compute_ms: 200 };
    r.context = {
      book: { id: r.book_id, name: r.book_name, currency: r.reporting_currency },
      snapshot_a: { id: r.snapshot_a_id, name: 'EOD A', as_of: r.as_of_a, item_count: 10, quote_count: 20, content_hash: 'aaa' },
      snapshot_b: { id: r.snapshot_b_id, name: 'EOD B', as_of: r.as_of_b, item_count: 11, quote_count: 20, content_hash: 'bbb' },
      market_changes: [{ kind: 'curve', id: 'c-eur', name: 'Example · EUR ESTR discount', change: 'changed', version_a: 1, version_b: 2, quotes_moved: 3, in_roll: false }],
      quotes_moved: 3,
      quotes_compared: 20,
      fx_rates: Object.entries(pnl.fx).map(([c, v]) => ({ currency: c, reporting_currency: r.reporting_currency ?? 'EUR', rate: v ?? null, source: 'snapshot B' })),
      engine_version: '0.17.0',
      platform_version: '0.10.2',
    };
    pnl.passes[r.id] = [r.roll_run_id!, ...r.factor_runs.map(f => f.run_id!)].map(
      (id, i) =>
        ({
          id,
          kind: 'pnl_roll',
          pnl_report_id: r.id,
          book_id: r.book_id,
          book_name: r.book_name,
          market_snapshot_id: r.snapshot_a_id,
          market_snapshot_name: 'EOD A',
          as_of: r.as_of_b,
          status: 'done',
          progress: { total: 24, done: 24, priced: 24 - i, refused: i, failed: 0 },
          timing: { wall_ms: 1500 },
          config: {},
          created_at: T0,
          updated_at: T0,
        }) as RunResponse,
    );
  }

  function get(full: string): OrchestratorResult<unknown> | null {
    const { path, query } = split(full);
    if (path === '/v1/pnl-reports') {
      base.calls.push({ method: 'GET', path: full });
      let rows = reports.filter(r => !(r as { _deleted?: boolean })._deleted);
      if (query.get('book_id')) rows = rows.filter(r => r.book_id === query.get('book_id'));
      if (query.get('status')) rows = rows.filter(r => r.status === query.get('status'));
      const run = query.get('run_id');
      if (run) rows = rows.filter(r => r.run_a_id === run || r.run_b_id === run);
      const limit = Number(query.get('limit') ?? 50);
      const offset = Number(query.get('offset') ?? 0);
      const items = rows.slice(offset, offset + limit).map(r => ({ ...JSON.parse(JSON.stringify(r)), breakdowns: null, top_movers: null, top_refused: null, waterfall: null, context: {} }));
      return ok({ items, page: { limit, offset, has_more: offset + limit < rows.length } });
    }
    let m = path.match(/^\/v1\/pnl-reports\/([^/]+)$/);
    if (m) {
      base.calls.push({ method: 'GET', path: full });
      const r = reports.find(x => x.id === m![1] && !(x as { _deleted?: boolean })._deleted);
      if (!r) return fail(404, 'pnl_report_not_found', 'P&L report not found');
      advance(r);
      return ok(JSON.parse(JSON.stringify(r)));
    }
    m = path.match(/^\/v1\/pnl-reports\/([^/]+)\/lines$/);
    if (m) {
      base.calls.push({ method: 'GET', path: full });
      let rows = lines[m[1]] ?? [];
      const f = (k: string, get: (l: PnlLine) => unknown) => {
        const v = query.get(k);
        if (v) rows = rows.filter(l => get(l) === v);
      };
      f('category', l => l.category);
      f('product_kind', l => l.product_kind);
      f('currency', l => l.currency);
      f('book_id', l => l.book_id);
      const q = (query.get('q') ?? '').toLowerCase();
      if (q) rows = rows.filter(l => `${l.trade_name} ${l.counterparty} ${l.trade_id} ${l.error?.code ?? ''}`.toLowerCase().includes(q));
      const totals = { ok: rows.filter(l => l.status === 'ok').length, residual: rows.filter(l => l.status === 'residual').length, excluded: rows.filter(l => l.status === 'excluded').length };
      f('status', l => l.status);
      const sort = query.get('sort');
      if (sort) {
        const desc = sort.startsWith('-');
        const key = sort.replace(/^-/, '');
        const val = (l: PnlLine): number | string | null => (key === 'abs_pnl' ? (l.pnl === null || l.pnl === undefined ? null : Math.abs(l.pnl)) : key === 'name' ? (l.trade_name ?? null) : ((l as unknown as Record<string, number | string | null>)[key] ?? null));
        rows = [...rows].sort((a, b) => {
          const x = val(a);
          const y = val(b);
          if (x === y) return 0;
          if (x === null) return 1;
          if (y === null) return -1;
          return (x < y ? -1 : 1) * (desc ? -1 : 1);
        });
      }
      const limit = Number(query.get('limit') ?? 100);
      const offset = Number(query.get('offset') ?? 0);
      return ok({ items: rows.slice(offset, offset + limit), page: { limit, offset, has_more: offset + limit < rows.length, total: rows.length, total_exact: true }, totals });
    }
    if (path === '/v1/runs' && query.get('pnl_report_id')) {
      base.calls.push({ method: 'GET', path: full });
      return ok({ items: pnl.passes[query.get('pnl_report_id')!] ?? [], page: { limit: 50, offset: 0, has_more: false } });
    }
    return null;
  }

  async function post(full: string, body: unknown): Promise<OrchestratorResult<unknown> | null> {
    const { path } = split(full);
    if (path !== '/v1/pnl-reports') return null;
    base.calls.push({ method: 'POST', path: full, body });
    const b = (body ?? {}) as Record<string, unknown>;
    if (!b.run_a_id) {
      // Reuse the book's run on each snapshot, else queue one (like the API).
      // Everything is checked before a run is queued: a refusal queues nothing.
      const config = b.allow_partial ? { allow_partial: true } : {};
      for (const k of ['snapshot_a_id', 'snapshot_b_id']) {
        const snap = b[k] as string;
        const refused = base.runState.runs.find(r => r.book_id === b.book_id && r.market_snapshot_id === snap) ? null : base.snapshotIncomplete(snap, config);
        if (refused) return refused;
      }
      for (const k of ['snapshot_a_id', 'snapshot_b_id']) {
        const snap = b[k] as string;
        if (!base.runState.runs.find(r => r.book_id === b.book_id && r.market_snapshot_id === snap)) await base.verbs.orchestratorPost('/v1/runs', { book_id: b.book_id, market_snapshot_id: snap, config });
      }
      const ra = base.runState.runs.find(r => r.book_id === b.book_id && r.market_snapshot_id === b.snapshot_a_id)!;
      const rb = base.runState.runs.find(r => r.book_id === b.book_id && r.market_snapshot_id === b.snapshot_b_id)!;
      return makeReport({ ...b, run_a_id: ra.id, run_b_id: rb.id });
    }
    return makeReport(b);
  }

  function del(full: string): OrchestratorResult<unknown> | null {
    const { path } = split(full);
    const m = path.match(/^\/v1\/pnl-reports\/([^/]+)$/);
    if (!m) return null;
    base.calls.push({ method: 'DELETE', path: full });
    const r = reports.find(x => x.id === m[1]);
    if (!r) return fail(404, 'pnl_report_not_found', 'P&L report not found');
    (r as { _deleted?: boolean })._deleted = true;
    return ok(undefined);
  }

  const verbs = {
    ...base.verbs,
    orchestratorGet: async (p: string) => get(p) ?? base.verbs.orchestratorGet(p),
    orchestratorPost: async (p: string, b: unknown) => (await post(p, b)) ?? base.verbs.orchestratorPost(p, b),
    orchestratorDelete: async (p: string) => del(p) ?? base.verbs.orchestratorDelete(p),
  };
  return { ...base, pnl, verbs };
}

export type FakePnlApi = ReturnType<typeof createFakePnlApi>;
