// The valuations client: the query string, the chart order, compare deltas, CSV.
import { afterEach, describe, expect, it, vi } from 'vitest';

const verbs = vi.hoisted(() => ({
  get: vi.fn(async (_p: string) => ({ ok: true, data: {}, duration_ms: 1 })),
}));
vi.mock('./orchestrator', () => ({ orchestratorGet: (p: string) => verbs.get(p) }));

import { chartRows, compareValuations, flattenMeasures, listTradeValuations, sourceLabel, valuationsCsv, type TradeValuation } from './valuations';

const row = (over: Partial<TradeValuation>): TradeValuation => ({
  history_id: 'h',
  priced_at: '2026-11-20T10:00:00Z',
  status: 'priced',
  source: 'manual',
  priced_trade_id: 't',
  as_of: '2026-11-18',
  npv: 1,
  measures: {},
  ...over,
});

afterEach(() => {
  verbs.get.mockClear();
});

describe('valuations client', () => {
  it('sends the filters and leaves the defaults out', async () => {
    await listTradeValuations('/v1/swaps/ir', 'id 1', { limit: 1000, offset: 0 });
    expect(verbs.get).toHaveBeenLastCalledWith('/v1/swaps/ir/id%201/valuations?limit=1000&offset=0');
    await listTradeValuations('/v1/cds', 'x', { from: '2026-11-01', to: '2026-11-30', source: 'run', latest: true, sort: 'as_of', limit: 10, offset: 20 });
    expect(verbs.get).toHaveBeenLastCalledWith('/v1/cds/x/valuations?limit=10&offset=20&from=2026-11-01&to=2026-11-30&source=run&latest=true&sort=as_of');
    await listTradeValuations('/v1/cds', 'x', { source: 'all', limit: 1, offset: 0 });
    expect(verbs.get).toHaveBeenLastCalledWith('/v1/cds/x/valuations?limit=1&offset=0');
  });

  it('charts the priced rows oldest first', () => {
    const rows = [
      row({ history_id: 'c', as_of: '2026-11-19', npv: 3 }),
      row({ history_id: 'r', as_of: '2026-11-19', npv: null, status: 'refused' }),
      row({ history_id: 'a', as_of: '2026-11-17', npv: 1 }),
      row({ history_id: 'b2', as_of: '2026-11-18', npv: 2, priced_at: '2026-11-20T11:00:00Z' }),
      row({ history_id: 'b1', as_of: '2026-11-18', npv: 2, priced_at: '2026-11-20T09:00:00Z' }),
    ];
    expect(chartRows(rows).map(r => r.history_id)).toEqual(['a', 'b1', 'b2', 'c']);
  });

  it('compares the NPV and every measure leaf', () => {
    const a = row({ npv: 100, measures: { fair_rate: 0.02, extras: { dv01: 5 }, swap_kind: 'zero_coupon' } });
    const b = row({ npv: 130, measures: { fair_rate: 0.025, leg_npvs: [{ npv: 1 }], swap_kind: 'zero_coupon' } });
    const out = compareValuations(a, b);
    expect(out.find(r => r.key === 'npv')).toEqual({ key: 'npv', a: 100, b: 130, delta: 30 });
    expect(out.find(r => r.key === 'fair_rate')?.delta).toBeCloseTo(0.005);
    expect(out.find(r => r.key === 'extras.dv01')).toEqual({ key: 'extras.dv01', a: 5, b: null, delta: null });
    expect(out.find(r => r.key === 'leg_npvs.0.npv')).toEqual({ key: 'leg_npvs.0.npv', a: null, b: 1, delta: null });
    expect(out.find(r => r.key === 'swap_kind')?.delta).toBeNull();
    expect(flattenMeasures({ a: true, b: null })).toEqual({ a: 'true' });
  });

  it('labels the source', () => {
    expect(sourceLabel({ source: 'run', book_name: 'Desk' })).toBe('Run · Desk');
    expect(sourceLabel({ source: 'manual' })).toBe('Price on this page');
  });

  it('writes CSV with quoting', () => {
    const csv = valuationsCsv([
      row({ as_of: '2026-11-18', npv: 1.5, currency: 'EUR', measures: { fair_rate: 0.02 } }),
      row({ status: 'refused', npv: null, error: { code: 'x', message: 'a, "b"' } }),
    ]);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('as_of,priced_at,status,npv,currency,change,previous_as_of,source,run_id,book_name,market_snapshot_id,snapshot_name,trade_version,error_code,error_message,measures,history_id');
    expect(lines[1]).toContain('2026-11-18,2026-11-20T10:00:00Z,priced,1.5,EUR,');
    expect(lines[1]).toContain('"{""fair_rate"":0.02}"');
    expect(lines[2]).toContain(',x,"a, ""b""",,h');
  });
});
