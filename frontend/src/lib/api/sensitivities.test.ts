import { afterEach, describe, expect, it, vi } from 'vitest';

const verbs = vi.hoisted(() => ({
  get: vi.fn(async (_p: string, _o?: unknown) => ({ ok: true, data: {}, duration_ms: 1 })),
  post: vi.fn(async (_p: string, _b: unknown) => ({ ok: true, data: { id: 'r1' }, duration_ms: 1 })),
  download: vi.fn(async (_p: string, _f: string) => ({ ok: true, data: undefined, duration_ms: 1 })),
}));
vi.mock('./orchestrator', () => ({
  orchestratorGet: (p: string, o?: unknown) => verbs.get(p, o),
  orchestratorPost: (p: string, b: unknown) => verbs.post(p, b),
  orchestratorDownload: (p: string, f: string) => verbs.download(p, f),
}));

import {
  createSensitivityRun,
  downloadSensitivityCsv,
  formatDelta,
  getSensitivitySummary,
  laddersByCurve,
  listSensitivities,
  orderPillars,
  parseTooManyScenarios,
  pillarDays,
  pillarLabel,
  previewSensitivityRun,
  scenarioFailures,
  scenarioRefusals,
  unusedScenarios,
  sensitivityConfig,
  type SensitivityRow,
} from './sensitivities';
import { ApiError } from './apiError';
import type { RunResponse } from './runs';

afterEach(() => {
  vi.clearAllMocks();
});

const row = (over: Partial<SensitivityRow>): SensitivityRow => ({ delta: 0, trades: 1, ...over });

describe('pillars', () => {
  it('reads tenors, overnight labels and dates in days', () => {
    expect(pillarDays('ON')).toBe(1);
    expect(pillarDays('1W')).toBe(7);
    expect(pillarDays('6M')).toBeCloseTo(182.6, 1);
    expect(pillarDays('10y')).toBeCloseTo(3652.5, 1);
    expect(pillarDays('1Y6M')).toBeCloseTo(365.25 + 182.625, 3);
    expect(pillarDays('2030-01-01')).toBeGreaterThan(20000);
    expect(pillarDays('OIS 2Y')).toBeNull();
    expect(pillarDays(null)).toBeNull();
  });

  it('orders by maturity, then quote index, labels without a tenor last', () => {
    const rows = [row({ pillar: '10Y', quote_index: 0 }), row({ pillar: '6M', quote_index: 2 }), row({ pillar: null, quote_label: 'odd', quote_index: 9 }), row({ pillar: 'ON', quote_index: 5 }), row({ pillar: '1Y', quote_index: 1 })];
    expect(orderPillars(rows).map(r => pillarLabel(r))).toEqual(['ON', '6M', '1Y', '10Y', 'odd']);
  });

  it('falls back to the quote index when no pillar reads as a tenor', () => {
    const rows = [row({ quote_label: 'b', quote_index: 2 }), row({ quote_label: 'a', quote_index: 1 })];
    expect(orderPillars(rows).map(r => r.quote_label)).toEqual(['a', 'b']);
    expect(pillarLabel(row({ quote_index: 3 }))).toBe('#3');
  });

  it('groups per curve and currency, each ladder in maturity order with its sum', () => {
    const ladders = laddersByCurve([
      row({ curve_id: 'a', curve_name: 'EUR', currency: 'EUR', pillar: '5Y', delta: -3 }),
      row({ curve_id: 'a', curve_name: 'EUR', currency: 'EUR', pillar: '1Y', delta: -1 }),
      row({ curve_id: 'a', curve_name: 'EUR', currency: 'USD', pillar: '1Y', delta: 2 }),
      row({ curve_id: 'b', curve_name: 'USD', currency: 'USD', pillar: '2Y', delta: 4 }),
    ]);
    expect(ladders.map(l => [l.key, l.sum, l.rows.map(r => r.pillar).join(',')])).toEqual([
      ['a|EUR', -4, '1Y,5Y'],
      ['a|USD', 2, '1Y'],
      ['b|USD', 4, '2Y'],
    ]);
  });
});

describe('formatDelta', () => {
  it('signs and rounds', () => {
    expect(formatDelta(1234.567)).toBe('+1,234.57');
    expect(formatDelta(-0.5)).toBe('-0.50');
    expect(formatDelta(-0.001)).toBe('0.00');
    expect(formatDelta(null)).toBe('—');
  });
});

describe('scenario refusals', () => {
  it('groups refused scenarios by code with examples', () => {
    const list = [
      { scenario: 0, curve_id: 'a', curve_name: 'EUR', pillar: '1Y', method: 'patched' as const },
      { scenario: 1, curve_id: 'a', curve_name: 'EUR', pillar: '2Y', method: 'refused' as const, code: 'quote_not_bumpable', message: 'linked' },
      { scenario: 2, curve_id: 'b', curve_name: 'USD', quote_label: 'OIS 3M', method: 'refused' as const, code: 'quote_not_bumpable', message: 'linked 2' },
      { scenario: 3, curve_id: 'b', curve_name: 'USD', pillar: '5Y', method: 'refused' as const, code: 'other' },
    ];
    expect(scenarioRefusals(list)).toEqual([
      { code: 'quote_not_bumpable', count: 2, sample_message: 'linked', examples: ['EUR 2Y', 'USD OIS 3M'] },
      { code: 'other', count: 1, sample_message: null, examples: ['USD 5Y'] },
    ]);
    expect(scenarioRefusals(undefined)).toEqual([]);
  });
});

describe('scenario failures and unused scenarios', () => {
  it('groups scenarios with failed trades by code and counts the unused ones', () => {
    const list = [
      { scenario: 0, curve_id: 'a', curve_name: 'EUR', pillar: '1Y', method: 'patched' as const, failed_trades: 3, code: 'missing_required_fixing', message: 'no fixing' },
      { scenario: 1, curve_id: 'a', curve_name: 'EUR', pillar: '2Y', method: 'rebuilt' as const, failed_trades: 1, code: 'missing_required_fixing' },
      { scenario: 2, curve_id: 'b', curve_name: 'GAS', method: 'unused' as const },
      { scenario: 3, curve_id: 'b', curve_name: 'GAS', method: 'unused' as const },
      { scenario: 4, curve_id: 'a', curve_name: 'EUR', pillar: '5Y', method: 'refused' as const, failed_trades: 9, code: 'quote_not_bumpable' },
    ];
    expect(scenarioFailures(list)).toEqual([{ code: 'missing_required_fixing', count: 2, trades: 4, sample_message: 'no fixing', examples: ['EUR 1Y', 'EUR 2Y'] }]);
    expect(unusedScenarios(list)).toBe(2);
  });
});

describe('too many scenarios', () => {
  it('reads the count, the limit and the curves from the 422', () => {
    const err = new ApiError({ code: 'sensitivity_too_many_scenarios', error: 'The run would have 812 scenarios', details: [{ field: 'sensitivity', rule: 'max_scenarios', scenarios: 812, limit: 500, curves: 9 }] }, 422);
    expect(parseTooManyScenarios(err)).toEqual({ count: 812, cap: 500, curves: 9, message: 'The run would have 812 scenarios' });
    expect(parseTooManyScenarios(new ApiError({ code: 'snapshot_incomplete', error: 'x' }, 422))).toBeNull();
    expect(parseTooManyScenarios(null)).toBeNull();
  });
});

describe('client', () => {
  it('queues a sensitivity run in the contract shape', async () => {
    await createSensitivityRun({ book_id: 'b', market_snapshot_id: 's', bump_bp: 2, mode: 'parallel', curve_ids: [] });
    expect(verbs.post).toHaveBeenCalledWith('/v1/runs', { kind: 'sensitivity', book_id: 'b', market_snapshot_id: 's', sensitivity: { bump_bp: 2, mode: 'parallel', curve_ids: null } });
    await createSensitivityRun({ book_id: 'b', market_snapshot_id: 's', bump_bp: 1, mode: 'per_quote', curve_ids: ['c1'], allow_partial: true });
    expect(verbs.post).toHaveBeenLastCalledWith('/v1/runs', {
      kind: 'sensitivity',
      book_id: 'b',
      market_snapshot_id: 's',
      sensitivity: { bump_bp: 1, mode: 'per_quote', curve_ids: ['c1'] },
      config: { allow_partial: true },
    });
  });

  it('reads the groupings, the summary and the export', async () => {
    await listSensitivities('r/1', { groupBy: 'trade', curveId: 'c', q: ' swap ', sort: '-abs_delta', limit: 50, offset: 100 });
    expect(verbs.get).toHaveBeenCalledWith('/v1/runs/r%2F1/sensitivities?group_by=trade&curve_id=c&q=swap&sort=-abs_delta&limit=50&offset=100', undefined);
    await listSensitivities('r1', { groupBy: 'pillar', tradeId: 't 1' });
    expect(verbs.get).toHaveBeenLastCalledWith('/v1/runs/r1/sensitivities?group_by=pillar&trade_id=t+1', undefined);
    await getSensitivitySummary('r1', { quiet: true });
    expect(verbs.get).toHaveBeenLastCalledWith('/v1/runs/r1/sensitivities/summary', { quiet: true });
    await downloadSensitivityCsv('r1abcdefgh');
    expect(verbs.download).toHaveBeenCalledWith('/v1/runs/r1abcdefgh/sensitivities/export.csv', 'sensitivities-r1abcdef.csv');
  });

  it('asks for a preview in the contract shape (nothing queued)', async () => {
    await previewSensitivityRun({ book_id: 'b', market_snapshot_id: null, bump_bp: 1, mode: 'per_quote', curve_ids: [] });
    expect(verbs.post).toHaveBeenLastCalledWith('/v1/runs/sensitivity-preview', {
      book_id: 'b',
      market_snapshot_id: null,
      include_sub_books: true,
      sensitivity: { bump_bp: 1, mode: 'per_quote', curve_ids: null },
    });
    await previewSensitivityRun({ book_id: 'b', market_snapshot_id: 's', bump_bp: 2, mode: 'parallel', curve_ids: ['c1'] });
    expect(verbs.post).toHaveBeenLastCalledWith('/v1/runs/sensitivity-preview', {
      book_id: 'b',
      market_snapshot_id: 's',
      include_sub_books: true,
      sensitivity: { bump_bp: 2, mode: 'parallel', curve_ids: ['c1'] },
    });
  });

  it('reads the bump settings from the run', () => {
    const run = { sensitivity: { bump_bp: 0.5, mode: 'parallel', curve_ids: ['x'] } } as unknown as RunResponse;
    expect(sensitivityConfig(run)).toEqual({ bumpBp: 0.5, mode: 'parallel', curveIds: ['x'] });
    expect(sensitivityConfig({ config: {} } as unknown as RunResponse)).toEqual({ bumpBp: null, mode: null, curveIds: null });
  });
});
