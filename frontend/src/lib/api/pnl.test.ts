// The P&L client's derived figures: waterfall bars and axis, the steps in a
// trade currency, labels, the previous run, progress, FX gaps, formatting,
// and the snapshot-coverage sentence.
import { describe, expect, it } from 'vitest';
import {
  driverLabel,
  formatCompact,
  formatPnl,
  fxMissingCurrencies,
  previousRun,
  reportProgressFraction,
  stepLabel,
  waterfallBars,
  waterfallRange,
  waterfallSteps,
  pnlOfSteps,
  type PnlFactor,
  type PnlReport,
} from './pnl';
import type { RunResponse } from './runs';
import { coverageSentence } from './snapshotCoverage';
import { pairProblem } from '../../pages/portfolio/pnl/NewPnlReportDialog';

const factors: PnlFactor[] = [{ key: 'curve:x', kind: 'curve', id: 'x', name: 'EUR ESTR discount', change: 'changed', pnl: -10 }];

describe('waterfall', () => {
  const steps = [
    { step: 'npv_a', value: 1_000_000 },
    { step: 'carry', value: 50 },
    { step: 'factor:curve:x', value: -200 },
    { step: 'cross_term', value: 5 },
    { step: 'new', value: 100 },
    { step: 'removed', value: null },
    { step: 'npv_b', value: 999_955 },
  ];

  it('floats every leg from the running total and ends on NPV B', () => {
    const bars = waterfallBars(steps, factors);
    expect(bars.map(b => b.measure)).toEqual(['absolute', 'relative', 'relative', 'relative', 'relative', 'relative', 'total']);
    expect(bars[2]).toMatchObject({ label: 'EUR ESTR discount', start: 1_000_050, end: 999_850 });
    // A null leg counts as 0; the last relative bar lands on NPV B.
    expect(bars[5].end).toBe(999_955);
    expect(bars[6].end).toBe(999_955);
  });

  it('zooms the value axis on the moves when the NPVs dwarf them', () => {
    const { range, fromZero } = waterfallRange(waterfallBars(steps));
    expect(fromZero).toBe(false);
    expect(range[0]).toBeGreaterThan(999_000);
    expect(range[0]).toBeLessThan(999_850);
    expect(range[1]).toBeGreaterThan(1_000_050);
    expect(range[1]).toBeLessThan(1_001_000);
  });

  it('starts at 0 when the moves are of the size of the NPVs', () => {
    const bars = waterfallBars([
      { step: 'npv_a', value: 100 },
      { step: 'market', value: -150 },
      { step: 'npv_b', value: -50 },
    ]);
    expect(waterfallRange(bars).fromZero).toBe(true);
  });

  it('builds the steps of a trade currency from its totals (no factor split there)', () => {
    const report = {
      reporting_currency: 'USD',
      waterfall: null,
      totals: { npv_a: null, npv_b: null, pnl: null, by_currency: { EUR: { npv_a: 10, npv_b: 13, pnl: 3, carry: 1, market: 2, new: 0, removed: 0, amended: 0, residual: 0, unpriced: 0 } } },
    } as unknown as PnlReport;
    expect(waterfallSteps(report, 'USD')).toBeNull();
    expect(waterfallSteps(report, null)).toBeNull();
    expect(waterfallSteps(report, 'EUR')!.map(s => s.step)).toEqual(['npv_a', 'carry', 'market', 'new', 'removed', 'amended', 'residual', 'unpriced', 'npv_b']);
    const withWf = { ...report, waterfall: [{ step: 'npv_a', value: 1 }] } as PnlReport;
    expect(waterfallSteps(withWf, 'USD')).toEqual([{ step: 'npv_a', value: 1 }]);
  });

  it('puts the cash settled in a trade currency between the legs and the unpriced, and leaves it out of the P&L', () => {
    // A coupon of 5 received: carry 1 + 5, NPV B lower by 5.
    const report = {
      reporting_currency: 'USD',
      waterfall: null,
      totals: { npv_a: null, npv_b: null, pnl: null, by_currency: { EUR: { npv_a: 10, npv_b: 10, pnl: 8, carry: 6, market: 2, new: 0, removed: 0, amended: 0, residual: 0, unpriced: -3, cash: 5 } } },
    } as unknown as PnlReport;
    const steps = waterfallSteps(report, 'EUR')!;
    expect(steps.map(s => s.step)).toEqual(['npv_a', 'carry', 'market', 'new', 'removed', 'amended', 'residual', 'cash_settled', 'unpriced', 'npv_b']);
    expect(steps.find(s => s.step === 'cash_settled')!.value).toBe(-5);
    expect(pnlOfSteps(steps)).toBe(8);
    // NPV B − NPV A = P&L − cash + unpriced.
    expect(steps.slice(1, -1).reduce((acc, s) => acc + (s.value ?? 0), 0)).toBe(10 - 10 - 3 + 3);
    expect(stepLabel('cash_settled')).toBe('Cash settled');
  });
});

describe('labels and formatting', () => {
  it('names steps, factors and drivers', () => {
    expect(stepLabel('carry')).toBe('Carry');
    expect(stepLabel('factor:curve:x', factors)).toBe('EUR ESTR discount');
    expect(driverLabel('market:curve:x', factors)).toBe('Market · EUR ESTR discount');
    expect(driverLabel(null)).toBe('—');
  });

  it('signs P&L and shortens amounts', () => {
    expect(formatPnl(1234.5)).toBe('+1,234.50');
    expect(formatPnl(-1)).toBe('−1.00');
    expect(formatPnl(null)).toBe('—');
    expect(formatCompact(-232_389_517)).toBe('−232M');
    expect(formatCompact(1_059_577)).toBe('+1.06M');
    expect(formatCompact(45_600)).toBe('+45.6k');
  });
});

describe('previous run', () => {
  const run = (id: string, as_of: string, created_at = '2026-11-20T00:00:00Z', extra: Partial<RunResponse> = {}) =>
    ({ id, book_id: 'b', as_of, created_at, status: 'done', kind: 'valuation', ...extra }) as RunResponse;

  it('takes the latest finished valuation run of the book before this one', () => {
    const b = run('B', '2026-11-20', '2026-11-21T00:00:00Z');
    const cands = [b, run('old', '2026-11-18'), run('prev', '2026-11-19'), run('other', '2026-11-19', undefined, { book_id: 'x' }), run('failed', '2026-11-19', '2026-11-20T05:00:00Z', { status: 'failed' }), run('roll', '2026-11-19', undefined, { kind: 'pnl_roll' })];
    expect(previousRun(b, cands)?.id).toBe('prev');
  });

  it('prefers an earlier date to an earlier run on the same date, and never takes a later one', () => {
    const b = run('B', '2026-11-20', '2026-11-20T10:00:00Z');
    const sameEarlier = run('same-earlier', '2026-11-20', '2026-11-20T09:00:00Z');
    expect(previousRun(b, [b, sameEarlier, run('day-before', '2026-11-19', '2026-11-19T09:00:00Z')])?.id).toBe('day-before');
    expect(previousRun(b, [b, sameEarlier, run('same-later', '2026-11-20', '2026-11-20T11:00:00Z')])?.id).toBe('same-earlier');
    expect(previousRun(b, [b])).toBeNull();
  });
});

describe('report state', () => {
  it('moves through runs (first half), the roll, then done', () => {
    const at = (progress: unknown, status = 'running') => reportProgressFraction({ status, progress } as PnlReport);
    expect(at({ stage: 'runs', runs: { a: { status: 'done' }, b: { status: 'running', progress: { done: 50, total: 100 } } } })).toBeCloseTo(0.375);
    expect(at({ stage: 'roll', runs: {}, roll: { done: 50, total: 100 } })).toBeCloseTo(0.725);
    expect(at({ stage: 'finished', runs: {} }, 'done')).toBe(1);
  });

  it('follows every valuation (A, B and all passes) when the backend counts them', () => {
    const at = (progress: unknown, status = 'running') => reportProgressFraction({ status, progress } as PnlReport);
    // Roll stage with 13 passes: 14 of A + B done, 30 of 87 pass valuations.
    expect(at({ stage: 'roll', runs: {}, roll: { done: 30, total: 87, passes: 13 }, overall_total: 101, overall_done: 44 })).toBeCloseTo(44 / 101);
    expect(at({ stage: 'runs', runs: {}, overall_total: 21, overall_done: 0, overall_estimated: true })).toBe(0);
  });

  it('names the currencies without an FX rate from the report', () => {
    expect(fxMissingCurrencies({ fx_missing: false } as PnlReport)).toEqual([]);
    expect(fxMissingCurrencies({ fx_missing_currencies: [] as string[] })).toEqual([]);
    expect(fxMissingCurrencies({ fx_missing: true, fx_missing_currencies: ['JPY', 'EUR'] } as PnlReport)).toEqual(['EUR', 'JPY']);
  });
});

describe('dialog checks', () => {
  it('refuses the same pick twice and A after B', () => {
    expect(pairProblem({ id: 'a', as_of: '2026-11-19' }, { id: 'b', as_of: '2026-11-20' }, 'run')).toBeNull();
    expect(pairProblem({ id: 'a', as_of: '2026-11-19' }, { id: 'a', as_of: '2026-11-19' }, 'snapshot')).toMatch(/same snapshot/);
    expect(pairProblem({ id: 'a', as_of: '2026-11-21' }, { id: 'b', as_of: '2026-11-20' }, 'run')).toMatch(/dated after B/);
    expect(pairProblem(null, { id: 'b', as_of: '2026-11-20' }, 'run')).toMatch(/Choose/);
  });
});

describe('snapshot coverage', () => {
  it('says what a snapshot holds for the book', () => {
    expect(coverageSentence({ positions: 1000, covered: 1000, missing_items: [], complete: true })).toBe('Covers all 1,000 positions.');
    expect(
      coverageSentence({
        positions: 1000,
        covered: 650,
        complete: false,
        missing_items: [
          { kind: 'index', id: 'i1', name: 'Euribor 6M', positions: 300 },
          { kind: 'credit_curve', id: 'c1', name: null, positions: 50 },
        ],
      }),
    ).toBe('Misses 2 market objects referenced by 350 positions: Euribor 6M (index, 300), c1 (credit curve, 50).');
  });
});
