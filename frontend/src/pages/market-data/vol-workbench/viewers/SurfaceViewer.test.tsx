// The one surface viewer on both data shapes: an equity grid (strikes, term
// structure at K/F through the forwards) and a swaption grid (spreads in bp,
// term structure at a spread), with the fitted region, the 3D / heatmap
// switch and the level dropdown.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const seen = vi.hoisted(() => [] as Array<{ data: Array<Record<string, unknown>>; layout: Record<string, any> }>);
vi.mock('react-plotly.js', () => ({
  default: (props: { data: Array<Record<string, unknown>>; layout: Record<string, any> }) => {
    seen.push(props);
    return null;
  },
}));

import SurfaceViewer, { type ViewerAxes } from './SurfaceViewer';
import { fittedRegions } from '../equity/surfaceRegions';
import { directMap } from '../equity/surfaceSlices';

/** A swaption grid: strikes are spreads in bp; the term structure is read at a spread. */
const spreadAxes = (levels: number[]): ViewerAxes => ({
  strikeTitle: 'Spread from ATM (bp)',
  strikeHover: 'spread',
  levels,
  atm: 0,
  levelLabel: 'Spread (bp)',
  fmtLevel: (l) => `${l > 0 ? '+' : ''}${l}`,
  map: directMap(levels),
  termTitle: (level, atm) => `Term structure at ${atm ? 'ATM' : `ATM ${level} bp`}`,
});

afterEach(() => {
  cleanup();
  seen.length = 0;
});

const EXPIRIES = ['2027-11-22', '2031-11-21'];
const TIMES = [1, 5];

describe('SurfaceViewer', () => {
  it('equity: strike × expiry, term structure at K/F through the forwards', () => {
    const regions = fittedRegions(EXPIRIES.map((e) => ({ expiry: e, usable: true })), [{ expiry: EXPIRIES[0], strike: 90 }, { expiry: EXPIRIES[0], strike: 110 }, { expiry: EXPIRIES[1], strike: 95 }, { expiry: EXPIRIES[1], strike: 105 }]);
    render(
      <SurfaceViewer
        surface={{ strikes: [80, 90, 100, 110, 120], expiries: EXPIRIES, z: [[0.3, 0.25, 0.2, 0.22, 0.3], [0.28, 0.24, 0.21, 0.22, 0.27]] }}
        times={TIMES}
        regions={regions}
        forwards={new Map([[EXPIRIES[0], 100], [EXPIRIES[1], 102]])}
        hideExtrapolation={false}
        onHideExtrapolation={() => {}}
      />,
    );
    expect(screen.getByTestId('eq-slices')).toHaveAttribute('data-moneyness', '1.00');
    expect(screen.getByTestId('eq-surface-3d')).toHaveAttribute('data-regions', 'yes');
    expect(screen.getByTestId('eq-term-moneyness')).toHaveValue('1.00');
    const surface3d = seen.find((p) => p.layout.scene);
    expect(surface3d?.layout.scene.xaxis.title.text).toBe('Strike');
  });

  it('swaption: spreads in bp, term structure at a spread, heatmap view', () => {
    const levels = [-100, -50, 0, 50, 100];
    const regions = { ranges: new Map([[EXPIRIES[0], { lo: -50, hi: 50, source: 'sheet' as const }], [EXPIRIES[1], { lo: 0, hi: 50, source: 'sheet' as const }]]), unusable: [], known: true };
    render(
      <SurfaceViewer
        surface={{ strikes: levels, expiries: EXPIRIES, z: [[0.0076, 0.0074, 0.00725, 0.0074, 0.0076], [0.0071, 0.007, 0.00685, 0.007, 0.0071]] }}
        times={TIMES}
        regions={regions}
        forwards={new Map([[EXPIRIES[0], 0.024], [EXPIRIES[1], 0.027]])}
        hideExtrapolation={false}
        onHideExtrapolation={() => {}}
        axes={spreadAxes(levels)}
        testPrefix="sw"
        controls={<span data-testid="extra-control">tenor</span>}
      />,
    );
    expect(screen.getByTestId('extra-control')).toBeInTheDocument();
    expect(screen.getByTestId('sw-slices')).toHaveAttribute('data-moneyness', '0');
    const term = screen.getByTestId('sw-term-moneyness');
    expect(term).toHaveValue('0');
    fireEvent.change(term, { target: { value: '+50' } });
    expect(screen.getByTestId('sw-slices')).toHaveAttribute('data-moneyness', '+50');
    expect(screen.getByTestId('sw-slices')).toHaveAttribute('data-locked', 'yes');
    const surface3d = seen.filter((p) => p.layout.scene).slice(-1)[0];
    expect(surface3d?.layout.scene.xaxis.title.text).toBe('Spread from ATM (bp)');
    // The term-structure line at +50 bp reads the grid at +50 on each expiry (fitted on both).
    const termChart = seen.filter((p) => !p.layout.scene && String(p.layout.title?.text ?? '').startsWith('Term structure')).slice(-1)[0];
    const fitted = termChart?.data.find((t: Record<string, unknown>) => String(t.name).endsWith('fitted')) as { y: number[] } | undefined;
    expect(fitted?.y.map((v) => Math.round(v * 1000) / 1000)).toEqual([0.74, 0.7]);
    fireEvent.click(screen.getByTestId('sw-surface-mode-heatmap'));
    expect(screen.getByTestId('sw-surface-heatmap')).toHaveAttribute('data-cols', '5');
    const heat = seen.filter((p) => (p.data[0] as { type?: string })?.type === 'heatmap').slice(-1)[0];
    expect(heat?.data).toHaveLength(2); // fitted + greyed extrapolated nodes
  });
});
