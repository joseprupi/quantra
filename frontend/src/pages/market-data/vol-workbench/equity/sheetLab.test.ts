// Sheet lab state: edits, undo / redo, presets, tick nudges, the sheet sent,
// auto mode and the diff of two runs. Synthetic numbers only.
import { describe, expect, it } from 'vitest';
import {
  activeLines,
  autoAllowed,
  crossQuote,
  editedCount,
  gridMaxDelta,
  initLab,
  labReducer,
  labSheet,
  nearestRow,
  nudgeValue,
  PARAM_CHANGE_EPS,
  paramChanged,
  paramDiff,
  spreadMoves,
  tickAt,
  widenSpread,
  type LabRow,
  type LabState,
} from './sheetLab';
import type { CalibrateResult, FitQuote, OptionQuoteSheet } from './types';

const sheet: OptionQuoteSheet = {
  id: 'S',
  underlying_id: 'SYN',
  quotes: [
    { expiry: '2025-07-18', strike: 90, call_bid: 10.1, call_ask: 10.5, put_bid: 0.4, put_ask: 0.6 },
    { expiry: '2025-07-18', strike: 100, call_bid: 2.9, call_ask: 3.3, put_bid: 2.8, put_ask: 3.2 },
    { expiry: '2025-08-15', strike: 100, call_bid: 4.0, call_ask: 4.4, put_bid: 3.9, put_ask: 4.3 },
  ],
};

const s0 = () => initLab(sheet);

describe('lab edits', () => {
  it('sets a cell, marks the row, undoes and redoes', () => {
    let s: LabState = labReducer(s0(), { type: 'setCell', id: 1, field: 'call_bid', value: 3.0 });
    expect(s.rows[1].line.call_bid).toBe(3.0);
    expect(s.version).toBe(1);
    expect(s.lastExpiry).toBe('2025-07-18');
    expect(editedCount(s)).toBe(1);
    expect(s.undo).toHaveLength(1);
    s = labReducer(s, { type: 'undo' });
    expect(s.rows[1].line.call_bid).toBe(2.9);
    expect(editedCount(s)).toBe(0);
    expect(s.redo).toHaveLength(1);
    s = labReducer(s, { type: 'redo' });
    expect(s.rows[1].line.call_bid).toBe(3.0);
    expect(s.version).toBe(3);
  });

  it('ignores a no-op and a non-finite value; empty clears the side', () => {
    const a = s0();
    expect(labReducer(a, { type: 'setCell', id: 1, field: 'call_bid', value: 2.9 })).toBe(a);
    expect(labReducer(a, { type: 'setCell', id: 1, field: 'call_bid', value: Number.NaN })).toBe(a);
    const s = labReducer(a, { type: 'setCell', id: 1, field: 'put_ask', value: undefined });
    expect('put_ask' in s.rows[1].line).toBe(false);
  });

  it('a new edit clears the redo list', () => {
    let s = labReducer(s0(), { type: 'setCell', id: 0, field: 'call_ask', value: 11 });
    s = labReducer(s, { type: 'undo' });
    s = labReducer(s, { type: 'setCell', id: 2, field: 'put_bid', value: 3.5 });
    expect(s.redo).toHaveLength(0);
  });

  it('presets: spread ×3, cross, expiry −20 %, drop expiry; revert all is one undoable edit', () => {
    expect(widenSpread(sheet.quotes[1])).toMatchObject({ call_bid: 2.5, call_ask: 3.7, put_bid: 2.4, put_ask: 3.6 });
    expect(widenSpread({ expiry: 'x', strike: 1, call_bid: 0.05, call_ask: 0.15 }).call_bid).toBe(0);
    expect(crossQuote(sheet.quotes[1])).toMatchObject({ call_bid: 3.3, call_ask: 2.9, put_bid: 2.8 });
    expect(crossQuote({ expiry: 'x', strike: 1, put_bid: 1, put_ask: 2 })).toMatchObject({ put_bid: 2, put_ask: 1 });

    let s = labReducer(s0(), { type: 'preset', preset: 'shiftExpiry', expiry: '2025-07-18' });
    expect(s.rows[0].line.call_bid).toBeCloseTo(8.08, 10);
    expect(s.rows[2].line.call_bid).toBe(4.0);
    expect(s.undo[0].patches).toHaveLength(2);
    s = labReducer(s, { type: 'preset', preset: 'dropExpiry', expiry: '2025-08-15' });
    expect(activeLines(s)).toBe(2);
    expect(labSheet(sheet, s).quotes.map((q) => q.expiry)).toEqual(['2025-07-18', '2025-07-18']);
    expect(labSheet(sheet, s).id).toBe('S');
    s = labReducer(s, { type: 'reset' });
    expect(editedCount(s)).toBe(0);
    expect(activeLines(s)).toBe(3);
    s = labReducer(s, { type: 'undo' });
    expect(editedCount(s)).toBe(3);
  });
});

describe('tick nudges', () => {
  it('tick 0.05 below 3, 0.10 from 3 (down across 3 uses 0.05), floored at 0', () => {
    expect(tickAt(2.95)).toBe(0.05);
    expect(tickAt(3)).toBe(0.1);
    expect(nudgeValue(2.95, 1)).toBe(3);
    expect(nudgeValue(3, 1)).toBe(3.1);
    expect(nudgeValue(3, -1)).toBe(2.95);
    expect(nudgeValue(10.1, 10)).toBe(11.1);
    expect(nudgeValue(0.05, -10)).toBe(0);
    expect(nudgeValue(undefined, 1)).toBe(0.05);
  });

  it('consecutive nudges of one cell are one undo step', () => {
    let s = labReducer(s0(), { type: 'nudge', id: 1, field: 'call_ask', ticks: 1 });
    s = labReducer(s, { type: 'nudge', id: 1, field: 'call_ask', ticks: 1 });
    s = labReducer(s, { type: 'nudge', id: 1, field: 'call_ask', ticks: 10 });
    expect(s.rows[1].line.call_ask).toBeCloseTo(4.5, 10);
    expect(s.undo).toHaveLength(1);
    expect(s.undo[0].label).toContain('+12 ticks');
    expect(s.version).toBe(3);
    s = labReducer(s, { type: 'nudge', id: 1, field: 'put_ask', ticks: -1 });
    expect(s.undo).toHaveLength(2);
    s = labReducer(labReducer(s, { type: 'undo' }), { type: 'undo' });
    expect(s.rows[1].line.call_ask).toBe(3.3);
    expect(editedCount(s)).toBe(0);
  });
});

describe('auto mode', () => {
  it('auto only when the last total run took under 3 s; first eSSVI run on its own; Andreasen-Huge never', () => {
    expect(autoAllowed('Ssvi', null)).toBe(true);
    expect(autoAllowed('Ssvi', 2999)).toBe(true);
    expect(autoAllowed('Ssvi', 3000)).toBe(false);
    expect(autoAllowed('Ssvi', 9000)).toBe(false);
    expect(autoAllowed('SviPerExpiry', null)).toBe(false);
    expect(autoAllowed('SviPerExpiry', 1500)).toBe(true);
    expect(autoAllowed('SviPerExpiry', 3500)).toBe(false);
    expect(autoAllowed('AndreasenHuge', null)).toBe(false);
    expect(autoAllowed('AndreasenHuge', 10)).toBe(false);
  });
});

describe('diff of two runs', () => {
  const grid = (vols: number[]): CalibrateResult => ({
    expiries: [
      { expiry: '2025-07-18', usable: true, svi: { a: 0.01, b: 0.1, sigma: 0.2, rho: -0.5, m: 0 } },
      { expiry: '2025-08-15', usable: true, svi: { a: 0.02, b: 0.1, sigma: 0.2, rho: -0.5, m: 0 } },
    ],
    grid_expiries: ['2025-07-18', '2025-08-15'],
    vol_surface_spec: { id: 'V', payload_type: 'BlackVolSpec', payload: { strikes: [90, 100], surface_vols: { n_rows: 2, n_cols: 2, values: vols } } },
  });

  it('parameters per slice and the largest grid move', () => {
    const before = grid([0.2, 0.18, 0.19, 0.17]);
    const after = grid([0.2, 0.18, 0.21, 0.17]);
    after.expiries[1].svi = { a: 0.025, b: 0.1, sigma: 0.2, rho: -0.5, m: 0 };
    const p = paramDiff(before, after);
    expect(p.map((r) => r.maxAbsChange)).toEqual([0, expect.closeTo(0.005, 10)]);
    const g = gridMaxDelta(before, after);
    expect(g).toMatchObject({ expiry: '2025-08-15', strike: 90, before: 0.19, after: 0.21 });
    expect((g as { maxAbs: number }).maxAbs).toBeCloseTo(0.02, 12);
    expect(p.map(paramChanged)).toEqual([false, true]);
  });

  it('float noise of a global refit is not a changed slice', () => {
    const before = grid([0.2, 0.18, 0.19, 0.17]);
    const after = grid([0.2, 0.18, 0.19, 0.17]);
    after.expiries[0].svi = { a: 0.01 + 1e-12, b: 0.1, sigma: 0.2, rho: -0.5, m: 0 };
    const [noise] = paramDiff(before, after);
    expect(noise.maxAbsChange).toBeGreaterThan(0);
    expect(paramChanged(noise)).toBe(false);
    expect(paramChanged({ ...noise, maxAbsChange: PARAM_CHANGE_EPS })).toBe(true);
    expect(paramChanged({ ...noise, maxAbsChange: null })).toBe(true); // slice added / removed
  });

  it('grids of other shapes are not compared', () => {
    const other = grid([0.2, 0.18, 0.19, 0.17]);
    (other.vol_surface_spec!.payload as { strikes: number[] }).strikes = [95, 100];
    expect(gridMaxDelta(grid([0.2, 0.18, 0.19, 0.17]), other)).toEqual({ reason: 'the two grids have different strikes or expiries' });
    expect(gridMaxDelta({ expiries: [] }, { expiries: [] })).toEqual({ reason: 'no returned grid' });
  });

  it('quotes that moved inside / outside the spread', () => {
    const q = (strike: number, inside: boolean, type = 'Put'): FitQuote => ({ expiry: '2025-07-18', strike, option_type: type, inside_spread: inside });
    const m = spreadMoves([q(90, true), q(100, false), q(110, true), q(120, true)], [q(90, false), q(100, true), q(110, true), q(130, true)]);
    expect(m.movedOut.map((x) => x.strike)).toEqual([90]);
    expect(m.movedIn.map((x) => x.strike)).toEqual([100]);
    expect(m.onlyBefore).toBe(1);
    expect(m.onlyAfter).toBe(1);
  });
});

describe('nearestRow (a click on the lab surface → the grid row)', () => {
  const line = (expiry: string, strike: number) => ({ expiry, strike, call_bid: 1, call_ask: 2 }) as unknown as LabRow['line'];
  const rows: LabRow[] = [
    { id: 0, line: line('2026-11-20', 2400), dropped: false },
    { id: 1, line: line('2026-11-20', 2500), dropped: false },
    { id: 2, line: line('2026-11-20', 2600), dropped: true },
    { id: 3, line: line('2026-12-18', 2550), dropped: false },
    { id: 4, line: line('2026-11-20', 2700), dropped: false },
  ];
  it('nearest strike on the clicked expiry only', () => {
    expect(nearestRow(rows, '2026-11-20', 2530)?.id).toBe(1);
    expect(nearestRow(rows, '2026-11-20', 2690)?.id).toBe(4);
    expect(nearestRow(rows, '2026-12-18', 2400)?.id).toBe(3);
  });
  it('live rows before dropped ones; ties take the lower strike', () => {
    expect(nearestRow(rows, '2026-11-20', 2600)?.id).toBe(1); // 2600 is dropped: 2500 and 2700 tie → 2500
    expect(nearestRow([rows[2]], '2026-11-20', 2600)?.id).toBe(2); // only a dropped row: still that row
  });
  it('no row on the expiry: null; no strike: the first live row', () => {
    expect(nearestRow(rows, '2027-01-15', 2500)).toBeNull();
    expect(nearestRow(rows, '2026-11-20', null)?.id).toBe(0);
  });
});
