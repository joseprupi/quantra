// The 3D surface is ONE plotly trace: plotly draws a cell only when its four
// corners are set, so splitting the grid into a fitted and an extrapolated
// trace left every cell between two expiries whose quoted ranges differ out
// of both (white holes). Plotly also blends the colour across a cell, so the
// mesh is doubled and each cell coloured flat by its status (no dark rim at the
// fitted edge). These tests pin that encoding.
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-plotly.js', () => ({ default: () => null }));

import { GREY_BAND, STATUS_COLORSCALE, doubledAxis, originalIndex, surfaceTrace } from './charts';
import { fittedRegions, surfaceView, type SurfaceView } from './surfaceRegions';

const strikes = [1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800];
const expiries = ['2026-12-18', '2027-01-15', '2027-03-19', '2027-06-18', '2027-09-17', '2027-12-17'];
// Row i: a smile; the unusable row has garbage that must not be drawn.
const z = expiries.map((_, i) => strikes.map((k) => 0.2 + 0.00002 * (k - 1400) ** 2 / 100 + 0.005 * i));
z[2][8] = Number.NaN; // a node the engine did not return
const line = (expiry: string, strike: number) => ({ expiry, strike });
const regions = fittedRegions(
  expiries.map((e) => ({ expiry: e, usable: e !== '2027-09-17', ...(e === '2027-09-17' ? { dropped_reason: 'no forward' } : {}) })),
  [
    // row 0 quoted 1100-1300, row 1 only 1500-1600 (jagged), row 2 1100-1200, row 3 1400, row 5 1100-1800
    line(expiries[0], 1100), line(expiries[0], 1300),
    line(expiries[1], 1500), line(expiries[1], 1600),
    line(expiries[2], 1100), line(expiries[2], 1200),
    line(expiries[3], 1400),
    line(expiries[4], 1300), line(expiries[4], 1500),
    line(expiries[5], 1100), line(expiries[5], 1800),
  ],
);
const view: SurfaceView = surfaceView({ strikes, expiries, z }, expiries.map((_, i) => 0.1 + 0.25 * i), regions);

type Grid = Array<Array<number | null>>;
type Trace = { x: number[]; y: number[]; z: Grid; surfacecolor: Grid; text: string[][]; colorscale: unknown; cmin: number; cmax: number; name: string };
/** Doubled-mesh index of original node i (any of its copies; the first). */
const d = (i: number) => Math.max(0, 2 * i - 1);
/** Original cell (i, k) drawn: the four corners of its doubled cell are set. */
const drawn = (g: Grid, i: number, k: number) => [g[2 * i][2 * k], g[2 * i][2 * k + 1], g[2 * i + 1][2 * k], g[2 * i + 1][2 * k + 1]].every((v) => v !== null);
const cellColours = (g: Grid, i: number, k: number) => [g[2 * i][2 * k], g[2 * i][2 * k + 1], g[2 * i + 1][2 * k], g[2 * i + 1][2 * k + 1]];

describe('doubled-node mesh', () => {
  it('maps each doubled node to its original node: 0, 1, 1, 2, 2, …, n−1', () => {
    expect([0, 1, 2, 3, 4, 5].map(originalIndex)).toEqual([0, 1, 1, 2, 2, 3]);
    expect(doubledAxis([10, 20, 30, 40])).toEqual([10, 20, 20, 30, 30, 40]);
    expect(doubledAxis([7])).toEqual([7]);
    expect(doubledAxis([])).toEqual([]);
  });
});

describe('3D surface: one trace, cells coloured flat by status', () => {
  it('shown: every usable node is set (no holes between rows); only non-finite nodes are null; unusable rows left out', () => {
    expect(view.omitted.map((o) => o.expiry)).toEqual(['2027-09-17']);
    const t = surfaceTrace(view, false) as Trace;
    expect(t.z).toHaveLength(2 * (5 - 1));
    expect(t.x).toEqual(doubledAxis(strikes));
    expect(t.y).toEqual(doubledAxis(view.rows.map((r) => r.time)));
    const nulls = new Set(t.z.flatMap((row, a) => row.map((v, b) => (v === null ? `${originalIndex(a)},${originalIndex(b)}` : null))).filter(Boolean));
    expect([...nulls]).toEqual(['2,8']);
    t.z.forEach((row, a) => row.forEach((v, b) => expect(v === null).toBe(t.surfacecolor[a][b] === null)));
    // The seam the two-trace version lost: row 0 fitted at 1200, row 1 extrapolated there.
    expect(view.status[0][2]).toBe('fitted');
    expect(view.status[1][2]).toBe('extrapolated');
    expect(drawn(t.z, 0, 2)).toBe(true);
    for (let i = 0; i < 4; i++) for (let k = 0; k < strikes.length - 2; k++) expect(drawn(t.z, i, k)).toBe(true);
    expect(t.cmin).toBe(0);
    expect(t.cmax).toBe(1);
    expect(t.colorscale).toBe(STATUS_COLORSCALE);
  });

  it('x, y, z and hover text follow the original node of every doubled node', () => {
    const t = surfaceTrace(view, false) as Trace;
    t.z.forEach((row, a) => row.forEach((v, b) => {
      const i = originalIndex(a);
      const k = originalIndex(b);
      expect(t.x[b]).toBe(strikes[k]);
      expect(t.y[a]).toBe(view.rows[i].time);
      expect(t.text[a][b]).toContain(view.status[i][k] === 'extrapolated' ? 'extrapolated' : 'fitted');
      if (Number.isFinite(view.all[i][k])) expect(v).toBeCloseTo(view.all[i][k] * 100, 12);
    }));
  });

  it('flat by status: a cell touching an extrapolated node is all grey, a fitted cell carries its corner vols on [GREY_BAND, 1]; no cell blends the two', () => {
    // The jagged fixture has no cell fitted on both rows; add two rows quoted 1100-1500 on top of it.
    const ex2 = [...expiries, '2028-06-16', '2028-12-15'];
    const z2 = [...z, z[5].map((v) => v + 0.01), z[5].map((v) => v + 0.02)];
    const r2 = fittedRegions(
      ex2.map((e) => ({ expiry: e, usable: e !== '2027-09-17' })),
      [
        line(ex2[0], 1100), line(ex2[0], 1300), line(ex2[1], 1500), line(ex2[1], 1600), line(ex2[2], 1100), line(ex2[2], 1200),
        line(ex2[3], 1400), line(ex2[5], 1100), line(ex2[5], 1800), line(ex2[6], 1100), line(ex2[6], 1500), line(ex2[7], 1100), line(ex2[7], 1500),
      ],
    );
    const v2 = surfaceView({ strikes, expiries: ex2, z: z2 }, ex2.map((_, i) => 0.1 + 0.25 * i), r2);
    const t = surfaceTrace(v2, false) as Trace;
    const [lo, hi] = v2.fittedVolRange!;
    let greyCells = 0;
    let fittedCells = 0;
    for (let i = 0; i < v2.rows.length - 1; i++) {
      for (let k = 0; k < strikes.length - 1; k++) {
        const corners = [[i, k], [i, k + 1], [i + 1, k], [i + 1, k + 1]];
        const cs = cellColours(t.surfacecolor, i, k);
        const set = cs.filter((c): c is number => c !== null);
        // The rim: never a grey corner next to a coloured one in the same cell.
        expect(set.every((c) => c === 0) || set.every((c) => c >= GREY_BAND)).toBe(true);
        if (corners.some(([a, b]) => v2.status[a][b] === 'extrapolated')) {
          expect(set.every((c) => c === 0)).toBe(true);
          greyCells += 1;
        } else {
          fittedCells += 1;
          cs.forEach((c, j) => {
            const [a, b] = corners[j];
            if (c === null) return;
            expect(c).toBeCloseTo(GREY_BAND + (1 - GREY_BAND) * (v2.all[a][b] - lo) / (hi - lo), 12);
          });
        }
      }
    }
    expect(greyCells).toBeGreaterThan(0);
    expect(fittedCells).toBe(8); // view rows 4-5 and 5-6 (quoted 1100-1800 / 1100-1500 / 1100-1500), strikes 1100-1500
    // A node shared by two fitted cells carries the same colour in both (smooth across fitted cells).
    expect(t.surfacecolor[2 * 5][2 * 2 - 1]).toBe(t.surfacecolor[2 * 5][2 * 2]);
    expect(t.surfacecolor[2 * 5][2 * 2]).toBeGreaterThanOrEqual(GREY_BAND);
    // The colour scale: grey under the band, Turbo from GREY_BAND to 1.
    expect(STATUS_COLORSCALE[0]).toEqual([0, '#a3a3a3']);
    expect(STATUS_COLORSCALE[1][0]).toBeLessThan(GREY_BAND);
    expect(STATUS_COLORSCALE[2]).toEqual([GREY_BAND, '#30123b']);
    expect(STATUS_COLORSCALE[STATUS_COLORSCALE.length - 1]).toEqual([1, '#7a0402']);
    for (let j = 1; j < STATUS_COLORSCALE.length; j++) expect(STATUS_COLORSCALE[j][0]).toBeGreaterThanOrEqual(STATUS_COLORSCALE[j - 1][0]);
  });

  it('hidden: fitted nodes + a one-node halo, so every cell touching a fitted node is drawn; far wings stay null', () => {
    const t = surfaceTrace(view, true) as Trace;
    expect(t.name).toBe('fitted (quoted strikes)');
    for (let i = 0; i < 4; i++) {
      for (let k = 0; k < strikes.length - 1; k++) {
        const corners = [[i, k], [i, k + 1], [i + 1, k], [i + 1, k + 1]];
        const touchesFitted = corners.some(([a, b]) => view.status[a][b] === 'fitted' && Number.isFinite(view.all[a][b]));
        const allFinite = corners.every(([a, b]) => Number.isFinite(view.all[a][b]));
        if (touchesFitted && allFinite) expect(drawn(t.z, i, k)).toBe(true);
        const set = cellColours(t.surfacecolor, i, k).filter((c): c is number => c !== null);
        expect(set.every((c) => c === 0) || set.every((c) => c >= GREY_BAND)).toBe(true);
      }
    }
    // A node is drawn iff it is within one node (rows and diagonals included) of a fitted node.
    view.status.forEach((row, i) => row.forEach((s, k) => {
      const near = [-1, 0, 1].some((di) => [-1, 0, 1].some((dk) => view.status[i + di]?.[k + dk] === 'fitted'));
      const v = t.z[d(i)][d(k)];
      if (!near) expect(v).toBeNull();
      else if (Number.isFinite(view.all[i][k])) expect(v).not.toBeNull();
      if (s === 'extrapolated' && v !== null) expect(t.surfacecolor[d(i)][d(k)]).toBe(0);
    }));
    // The 1800 wing of rows 0 and 1 is two nodes from any fitted node: hidden.
    expect(t.z[d(0)][d(8)]).toBeNull();
    expect(t.z[d(1)][d(8)]).toBeNull();
  });

  it('no region info: the grid as returned on Turbo, no status colour', () => {
    const v = surfaceView({ strikes, expiries, z }, expiries.map((_, i) => i), null);
    const t = surfaceTrace(v, false) as { name: string; z: Grid; x: number[]; surfacecolor?: unknown; colorscale: Array<[number, string]> };
    expect(t.name).toBe('returned grid');
    expect(t.surfacecolor).toBeUndefined();
    expect(t.x).toEqual(strikes);
    expect(t.z.flat().filter((x) => x === null)).toHaveLength(1);
    expect(t.colorscale[0]).toEqual([0, '#30123b']);
  });
});
