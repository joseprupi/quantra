// The smile / term-structure slices of the Calibrate surface: nearest expiry
// and moneyness from a surface point, lock / unlock, term-structure
// interpolation, market points, and the SurfaceSlices component wiring
// (highlighted lines on the 3D surface, click locks, follow hover, dropdowns).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const seen = vi.hoisted(() => [] as Array<{ data: unknown; layout: unknown; onHover?: (e: unknown) => void; onClick?: (e: unknown) => void }>);
vi.mock('react-plotly.js', () => ({
  default: (props: { data: unknown; layout: unknown; onHover?: (e: unknown) => void; onClick?: (e: unknown) => void }) => {
    seen.push(props);
    return null;
  },
}));

import SurfaceSlices from '../viewers/SurfaceViewer';
import { SELECTED_EXPIRY_COLOR, SELECTED_MONEYNESS_COLOR, smileHeading, stepIndex } from './smileSelection';
import { fittedRegions, surfaceView } from './surfaceRegions';
import {
  MONEYNESS_LEVELS,
  eventPoint,
  expiryLine,
  nearestStrikeIndex,
  strikeLine,
  initialSlices,
  interpInStrike,
  marketTermPoints,
  nearestMoneyness,
  pointToSelection,
  sliceReducer,
  termStructure,
} from './surfaceSlices';

const STRIKES = [2000, 2250, 2500, 2750, 3000];
const Z = [[0.4, 0.3, 0.2, 0.25, 0.9], [0.38, 0.29, 0.21, 0.24, 0.8]];
const EXPIRIES = ['2026-11-20', '2026-11-27'];
const TIMES = [0.0274, 0.0466];
const FWD = new Map([['2026-11-20', 2500], ['2026-11-27', 2400]]);
const REGIONS = fittedRegions(
  [{ expiry: '2026-11-20', usable: true }, { expiry: '2026-11-27', usable: true }],
  [{ expiry: '2026-11-20', strike: 2250 }, { expiry: '2026-11-20', strike: 2600 }, { expiry: '2026-11-27', strike: 2400 }, { expiry: '2026-11-27', strike: 2800 }],
);

describe('slice mapping', () => {
  it('moneyness levels 0.70..1.30 step 0.05; nearest level', () => {
    expect(MONEYNESS_LEVELS[0]).toBe(0.7);
    expect(MONEYNESS_LEVELS[MONEYNESS_LEVELS.length - 1]).toBe(1.3);
    expect(MONEYNESS_LEVELS).toContain(1);
    expect(nearestMoneyness(MONEYNESS_LEVELS, 1.02)).toBe(1);
    expect(nearestMoneyness(MONEYNESS_LEVELS, 1.04)).toBe(1.05);
    expect(nearestMoneyness(MONEYNESS_LEVELS, 0.1)).toBe(0.7);
    expect(nearestMoneyness(MONEYNESS_LEVELS, Number.NaN)).toBeNull();
  });

  it('a surface point maps to the nearest expiry and the nearest K/F with that expiry forward', () => {
    const rows = EXPIRIES.map((e, i) => ({ expiry: e, time: TIMES[i] }));
    expect(pointToSelection(rows, FWD, { strike: 2500, time: 0.03 })).toEqual({ expiry: '2026-11-20', moneyness: 1 });
    // 2640 / 2400 = 1.1 on the second expiry
    expect(pointToSelection(rows, FWD, { strike: 2640, time: 0.045 })).toEqual({ expiry: '2026-11-27', moneyness: 1.1 });
    // no forward: moneyness unknown (kept by the reducer)
    expect(pointToSelection(rows, new Map(), { strike: 2500, time: 0.03 })).toEqual({ expiry: '2026-11-20', moneyness: null });
    expect(pointToSelection([], FWD, { strike: 2500, time: 0.03 })).toEqual({ expiry: null, moneyness: null });
  });

  it('eventPoint reads x (strike) and y (time); stepIndex clamps; smile heading', () => {
    expect(eventPoint({ points: [{ x: 2500, y: 0.0466, z: 21 }] })).toEqual({ strike: 2500, time: 0.0466 });
    expect(eventPoint({ points: [] })).toBeNull();
    expect(eventPoint(null)).toBeNull();
    expect(stepIndex(0, -1, 3)).toBe(0);
    expect(stepIndex(2, 1, 3)).toBe(2);
    expect(stepIndex(1, 1, 3)).toBe(2);
    expect(smileHeading('Fri 20 Nov 2026', 0, 12)).toBe('Smile at Fri 20 Nov 2026 (expiry 1 of 12)');
  });
});

describe('lock / unlock', () => {
  it('hover previews while unlocked; click locks; locked ignores hover; follow unlocks; dropdowns lock', () => {
    let s = initialSlices('2026-11-20');
    expect(s).toEqual({ expiry: '2026-11-20', moneyness: 1, locked: false });
    s = sliceReducer(s, { type: 'hover', expiry: '2026-11-27', moneyness: 1.1 });
    expect(s).toEqual({ expiry: '2026-11-27', moneyness: 1.1, locked: false });
    // same hover again: the very same state (no re-render)
    expect(sliceReducer(s, { type: 'hover', expiry: '2026-11-27', moneyness: 1.1 })).toBe(s);
    // unknown moneyness keeps the current one
    expect(sliceReducer(s, { type: 'hover', expiry: '2026-11-20', moneyness: null }).moneyness).toBe(1.1);
    s = sliceReducer(s, { type: 'click', expiry: '2026-11-20', moneyness: 0.9 });
    expect(s).toEqual({ expiry: '2026-11-20', moneyness: 0.9, locked: true });
    expect(sliceReducer(s, { type: 'hover', expiry: '2026-11-27', moneyness: 1.2 })).toBe(s);
    s = sliceReducer(s, { type: 'follow', follow: true });
    expect(s.locked).toBe(false);
    expect(sliceReducer(s, { type: 'hover', expiry: '2026-11-27', moneyness: 1.2 })).toMatchObject({ expiry: '2026-11-27', moneyness: 1.2 });
    expect(sliceReducer(s, { type: 'setExpiry', expiry: '2026-11-27' })).toMatchObject({ expiry: '2026-11-27', locked: true });
    expect(sliceReducer(s, { type: 'setMoneyness', moneyness: 1.3 })).toMatchObject({ moneyness: 1.3, locked: true });
    expect(sliceReducer(s, { type: 'reset', expiry: 'x' })).toEqual(initialSlices('x'));
  });
});

describe('term structure', () => {
  it('interpolates the grid in strike; null outside the grid', () => {
    expect(interpInStrike(STRIKES, Z[0], 2375)).toBeCloseTo(0.25, 12);
    expect(interpInStrike(STRIKES, Z[0], 2500)).toBe(0.2);
    expect(interpInStrike(STRIKES, Z[0], 1999)).toBeNull();
    expect(interpInStrike(STRIKES, Z[0], 3001)).toBeNull();
    expect(interpInStrike(STRIKES, [0.4, null, 0.2, 0.25, 0.9], 2100)).toBeNull();
  });

  it('K = m × F per expiry, fitted inside the quoted strikes', () => {
    const view = surfaceView({ strikes: STRIKES, expiries: EXPIRIES, z: Z }, TIMES, REGIONS);
    const atm = termStructure(view, FWD, 1);
    expect(atm.map((p) => p.strike)).toEqual([2500, 2400]);
    expect(atm[0].vol).toBeCloseTo(0.2, 12);
    // 2400 on row 2: between 2250 (0.29) and 2500 (0.21): 0.29 - 0.6 * 0.08
    expect(atm[1].vol).toBeCloseTo(0.242, 12);
    expect(atm.map((p) => p.status)).toEqual(['fitted', 'fitted']);
    const wing = termStructure(view, FWD, 1.2);
    // 3000 on row 1 (fitted 2250..2600) → extrapolated; 2880 on row 2 → extrapolated
    expect(wing.map((p) => p.status)).toEqual(['extrapolated', 'extrapolated']);
    expect(wing[0].vol).toBeCloseTo(0.9, 12);
    // no forward on an expiry: skipped
    expect(termStructure(view, new Map([['2026-11-20', 2500]]), 1)).toHaveLength(1);
    // no regions: unknown
    expect(termStructure(surfaceView({ strikes: STRIKES, expiries: EXPIRIES, z: Z }, TIMES, null), FWD, 1).map((p) => p.status)).toEqual(['unknown', 'unknown']);
  });

  it('market points: the quote nearest to m per expiry within half a step', () => {
    const quotes = [
      { expiry: '2026-11-20', strike: 2510, market_vol: 0.21 },
      { expiry: '2026-11-20', strike: 2550, market_vol: 0.19 },
      { expiry: '2026-11-27', strike: 2600, market_vol: 0.2 },
    ];
    const times = new Map(EXPIRIES.map((e, i) => [e, TIMES[i]]));
    expect(marketTermPoints(quotes, FWD, times, 1)).toEqual([{ expiry: '2026-11-20', time: 0.0274, strike: 2510, vol: 0.21 }]);
    expect(marketTermPoints(null, FWD, times, 1)).toEqual([]);
  });
});

describe('SurfaceSlices', () => {
  let rafs: FrameRequestCallback[] = [];
  beforeEach(() => {
    rafs = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafs.push(cb);
      return rafs.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
  });
  afterEach(() => {
    cleanup();
    seen.length = 0;
    vi.unstubAllGlobals();
  });
  const flush = () => act(() => {
    const cbs = rafs;
    rafs = [];
    cbs.forEach((cb) => cb(0));
  });
  type Trace = { name: string; x?: number[]; y?: number[]; z?: Array<number | null>; line?: { color: string } };
  const surfaceProps = () => [...seen].reverse().find((p) => (p.data as Array<{ type?: string }>).some((t) => t.type === 'surface'))!;
  const traceNames = () => (surfaceProps().data as Trace[]).map((t) => t.name);

  const renderSlices = () => render(
    <SurfaceSlices
      surface={{ strikes: STRIKES, expiries: EXPIRIES, z: Z }}
      times={TIMES}
      regions={REGIONS}
      forwards={FWD}
      hideExtrapolation={false}
      onHideExtrapolation={() => undefined}
      requestId="r1"
    />,
  );

  it('lays the slices out beside the 3D surface: two columns from 1100 px, the 3D card fills its column, equal header rows', () => {
    renderSlices();
    const grid = screen.getByTestId('eq-slices-grid');
    expect(grid.className).toContain('grid-cols-1');
    expect(grid.className).toContain('min-[1100px]:grid-cols-2');
    expect(grid.className).toContain('items-stretch');
    const left = screen.getByTestId('eq-slices-left');
    expect(left).toContainElement(screen.getByTestId('eq-calibrate-smile'));
    expect(left).toContainElement(screen.getByTestId('eq-term-structure'));
    const surface = screen.getByTestId('eq-surface-3d');
    expect(screen.getByTestId('eq-slices-right')).toContainElement(surface);
    expect(surface).toHaveAttribute('data-fill', 'yes');
    expect(surface.className).toContain('h-full');
    // the three cards start with a control row of the same fixed height
    for (const card of [screen.getByTestId('eq-calibrate-smile'), screen.getByTestId('eq-term-structure'), surface]) {
      expect((card.firstElementChild as HTMLElement).className).toContain('h-8');
    }
    // the follow / extrapolation controls sit above both columns, not in the left one
    expect(left).not.toContainElement(screen.getByTestId('eq-slices-follow'));
  });

  it('draws both selections on the surface; hover previews once per frame; click locks; follow hover unlocks', () => {
    renderSlices();
    const slices = screen.getByTestId('eq-slices');
    expect(slices).toHaveAttribute('data-expiry', '2026-11-20');
    expect(slices).toHaveAttribute('data-moneyness', '1.00');
    expect(slices).toHaveAttribute('data-locked', 'no');
    expect(traceNames()).toEqual(expect.arrayContaining(['selected expiry', 'selected moneyness']));
    const traces = surfaceProps().data as Trace[];
    const exp = traces.find((t) => t.name === 'selected expiry')!;
    expect(exp.line!.color).toBe(SELECTED_EXPIRY_COLOR);
    expect(exp.y).toEqual([0.0274, 0.0274, 0.0274, 0.0274, 0.0274]);
    const mon = traces.find((t) => t.name === 'selected moneyness')!;
    expect(mon.line!.color).toBe(SELECTED_MONEYNESS_COLOR);
    expect(mon.x).toEqual([2500, 2400]);
    expect(mon.z![1]).toBeCloseTo(24.2, 9);
    const titles = seen.map((p) => (p.layout as { title?: { text?: string } }).title?.text ?? '');
    expect(titles.some((t) => /^Smile at .*20.*Nov.*2026 \(expiry 1 of 2\)/.test(t))).toBe(true);
    expect(titles.some((t) => t.startsWith('Term structure at K/F 1.00 (at the money)'))).toBe(true);

    // hover: nothing until the frame, two events in one frame → one update with the last
    act(() => {
      surfaceProps().onHover!({ points: [{ x: 2400, y: 0.03 }] });
      surfaceProps().onHover!({ points: [{ x: 2640, y: 0.045 }] });
    });
    expect(slices).toHaveAttribute('data-expiry', '2026-11-20');
    expect(rafs).toHaveLength(1);
    flush();
    expect(slices).toHaveAttribute('data-expiry', '2026-11-27');
    expect(slices).toHaveAttribute('data-moneyness', '1.10');

    // click locks and sets the dropdowns
    act(() => surfaceProps().onClick!({ points: [{ x: 2250, y: 0.02 }] }));
    expect(slices).toHaveAttribute('data-locked', 'yes');
    expect(screen.getByTestId('eq-calibrate-smile-expiry')).toHaveValue('2026-11-20');
    expect(screen.getByTestId('eq-term-moneyness')).toHaveValue('0.90');
    act(() => surfaceProps().onHover!({ points: [{ x: 2640, y: 0.045 }] }));
    flush();
    expect(slices).toHaveAttribute('data-expiry', '2026-11-20');

    fireEvent.click(screen.getByTestId('eq-slices-follow'));
    expect(slices).toHaveAttribute('data-locked', 'no');
    act(() => surfaceProps().onHover!({ points: [{ x: 2640, y: 0.045 }] }));
    flush();
    expect(slices).toHaveAttribute('data-expiry', '2026-11-27');
  });

  it('dropdowns, ← / → buttons and arrow keys set the slices (and lock)', () => {
    renderSlices();
    const slices = screen.getByTestId('eq-slices');
    fireEvent.change(screen.getByTestId('eq-term-moneyness'), { target: { value: '1.20' } });
    expect(slices).toHaveAttribute('data-moneyness', '1.20');
    expect(slices).toHaveAttribute('data-locked', 'yes');
    fireEvent.click(screen.getByTestId('eq-smile-next'));
    expect(slices).toHaveAttribute('data-expiry', '2026-11-27');
    expect(screen.getByTestId('eq-smile-next')).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId('eq-calibrate-smile-expiry'), { key: 'ArrowLeft' });
    expect(slices).toHaveAttribute('data-expiry', '2026-11-20');
    fireEvent.change(screen.getByTestId('eq-calibrate-smile-expiry'), { target: { value: '2026-11-27' } });
    expect(slices).toHaveAttribute('data-expiry', '2026-11-27');
  });
});

describe('highlight lines shared with the Sheet lab', () => {
  const view = surfaceView({ strikes: STRIKES, expiries: EXPIRIES, z: Z }, TIMES, REGIONS);
  it('expiry line: the row at its time; fitted part only when hidden; unknown expiry → null', () => {
    const all = expiryLine(view, '2026-11-27', false)!;
    expect(all.x).toEqual(STRIKES);
    expect(all.y).toEqual(STRIKES.map(() => TIMES[1]));
    expect(all.z).toEqual(Z[1]);
    const fitted = expiryLine(view, '2026-11-27', true)!;
    expect(fitted.z.filter((v) => v !== null).length).toBeLessThan(STRIKES.length);
    expect(expiryLine(view, '2027-01-01', false)).toBeNull();
    expect(expiryLine(view, null, false)).toBeNull();
  });
  it('strike line: the grid column nearest the strike across expiries', () => {
    expect(nearestStrikeIndex(STRIKES, 2620)).toBe(2);
    expect(nearestStrikeIndex(STRIKES, Number.NaN)).toBe(-1);
    const col = strikeLine(view, 2620, false)!;
    expect(col.x).toEqual([2500, 2500]);
    expect(col.y).toEqual(TIMES);
    expect(col.z).toEqual([Z[0][2], Z[1][2]]);
    expect(strikeLine(view, null, false)).toBeNull();
    // 3000 is extrapolated on both expiries: hidden → nothing to draw
    expect(strikeLine(view, 3000, true)).toBeNull();
  });
  it('clearPreview ends an unlocked preview and keeps a locked pick', () => {
    const preview = sliceReducer(initialSlices(null), { type: 'hover', expiry: '2026-11-20', moneyness: null });
    expect(sliceReducer(preview, { type: 'clearPreview' }).expiry).toBeNull();
    const locked = sliceReducer(preview, { type: 'click', expiry: '2026-11-27', moneyness: null });
    expect(sliceReducer(locked, { type: 'clearPreview' })).toBe(locked);
  });
});
