// Zoom must survive re-renders: react-plotly only redraws when the data /
// layout / config objects change identity, and plotly only keeps the user's
// zoom across a redraw while layout.uirevision stays the same. A re-render
// with the same dataset must hand plotly the very same objects; a new
// dataset must change uirevision.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import validateResult from './fixtures/synthetic_ndx_svi_validate_result.json';
import type { ValidateResult } from './types';

const seen = vi.hoisted(() => [] as Array<{ data: unknown; layout: { uirevision?: string }; config: unknown }>);
vi.mock('react-plotly.js', () => ({
  default: (props: { data: unknown; layout: { uirevision?: string }; config: unknown }) => {
    seen.push(props);
    return null;
  },
}));

import { GridSurface3D, SmileChart, type LineSeries } from './charts';
import { fittedRegions } from './surfaceRegions';
import { AtmErrorChart, McErrorChart, ResidualMap } from './ValidationCharts';
import { SampledAgo } from '../EditorHeaderBar';

afterEach(() => {
  cleanup();
  seen.length = 0;
  vi.useRealTimers();
});

const v = validateResult as unknown as ValidateResult;
const edges = v.inputs_echo!.maturity_edges;
const last = () => seen[seen.length - 1];

describe('plotly zoom survives re-renders', () => {
  it('smile chart: same data → same uirevision and the same layout/data objects; new dataset → new uirevision', () => {
    const lines: LineSeries[] = [{ name: 'surface', x: [90, 100, 110], y: [0.2, 0.18, 0.19], color: '#2563eb' }];
    const { rerender } = render(<SmileChart title="t" lines={lines} uirevision="req-1|2026-12-18" />);
    const first = last();
    expect(first.layout.uirevision).toBe('req-1|2026-12-18');
    rerender(<SmileChart title="t" lines={lines} uirevision="req-1|2026-12-18" />);
    const second = last();
    expect(second.layout).toBe(first.layout);
    expect(second.data).toBe(first.data);
    expect(second.config).toBe(first.config);
    rerender(<SmileChart title="t" lines={lines} uirevision="req-2|2026-12-18" />);
    expect(last().layout.uirevision).toBe('req-2|2026-12-18');
    expect(last().layout).not.toBe(first.layout);
  });

  it('validation charts: a parent re-render with the same response keeps uirevision and layout identity', () => {
    const tree = (quotes = v.fit!.quotes) => (
      <>
        <ResidualMap quotes={quotes} maturityEdges={edges} />
        <AtmErrorChart atm={v.fit?.atm_error_per_expiry} />
        <McErrorChart quotes={v.simulation?.quotes} maturityEdges={edges} />
      </>
    );
    const { rerender } = render(tree());
    const before = seen.slice();
    expect(before.length).toBeGreaterThanOrEqual(2);
    before.forEach((p) => expect(p.layout.uirevision).toBeTruthy());
    seen.length = 0;
    rerender(tree());
    // memo'd charts with unchanged props do not even re-render
    expect(seen.length).toBe(0);
    const residualRev = before[0].layout.uirevision;
    rerender(tree(v.fit!.quotes!.slice()));
    // a new response block → a new revision for the residual map
    const residual = seen.find((p) => p.layout.uirevision !== undefined)!;
    expect(residual.layout.uirevision).not.toBe(residualRev);
  });

  it('3D grid: full grid with extrapolation shaded by default, hidden and cropped on toggle, camera (uirevision) kept', () => {
    const strikes = [2000, 2250, 2500, 2750, 3000];
    const z = [[0.4, 0.3, 0.2, 0.25, 0.9], [0.38, 0.29, 0.21, 0.24, 0.8]];
    const expiryLabels = ['2026-11-20', '2026-11-27'];
    const regions = fittedRegions(
      [{ expiry: '2026-11-20', usable: true }, { expiry: '2026-11-27', usable: true }],
      [{ expiry: '2026-11-20', strike: 2250 }, { expiry: '2026-11-20', strike: 2600 }, { expiry: '2026-11-27', strike: 2400 }, { expiry: '2026-11-27', strike: 2800 }],
    );
    type Trace = { type: string; name: string; z?: Array<Array<number | null>>; surfacecolor?: Array<Array<number | null>>; opacity?: number };
    type Scene = { scene: { xaxis: { range?: number[] }; zaxis: { range?: number[] }; yaxis: { tickvals: number[]; ticktext: string[] } } };
    const { rerender, getByTestId } = render(<GridSurface3D strikes={strikes} expiryLabels={expiryLabels} z={z} times={[0.0274, 0.0466]} regions={regions} />);
    // Default: everything drawn as ONE surface (no holes between rows), extrapolated nodes grey, strikes not cropped.
    const shown = last();
    const names = (shown.data as Trace[]).map((t) => t.name);
    expect(names).toEqual(['surface: colour = fitted vol, grey = extrapolated', 'fitted edge (quoted strikes)']);
    const surf = (shown.data as Trace[])[0];
    expect(surf.z!.flat().some((v) => v === null)).toBe(false);
    expect(surf.surfacecolor!.flat().some((v) => v === null)).toBe(false);
    expect(surf.opacity).toBeUndefined();
    expect((shown.layout as unknown as Scene).scene.xaxis.range).toBeUndefined();
    // Vol axis up to max(fitted max × 1.1, extrapolated max) = 90 % (= 3 × 30 %, not capped).
    const zr = (shown.layout as unknown as Scene).scene.zaxis.range!;
    expect(zr[0]).toBeCloseTo(18, 9);
    expect(zr[1]).toBeCloseTo(90, 9);
    expect(getByTestId('eq-surface-3d')).toHaveAttribute('data-hidden', 'no');
    expect(getByTestId('eq-surface-3d')).toHaveAttribute('data-vol-capped', 'no');
    expect(getByTestId('eq-surface-caption')).toHaveTextContent('Grey = extrapolated (no quotes)');
    expect(getByTestId('eq-surface-caption')).not.toHaveTextContent('vol axis capped');
    expect((shown.layout as unknown as Scene).scene.yaxis.ticktext).toEqual(['20 Nov 26', '27 Nov 26']);
    // Ticked: fitted region only, axes framed to it.
    rerender(<GridSurface3D strikes={strikes} expiryLabels={expiryLabels} z={z} times={[0.0274, 0.0466]} regions={regions} hideExtrapolation />);
    const hidden = last();
    const traces = hidden.data as Trace[];
    expect(traces.map((t) => t.name)).toEqual(['fitted (quoted strikes)', 'fitted edge (quoted strikes)']);
    // Fitted nodes 2250-2500 on row 0, 2500-2750 on row 1: the one-node halo (diagonals and the other row included) covers this small grid.
    // Doubled-node mesh (each cell owns its corners): strikes 0,1,1,2,2,3,3,4.
    const row0 = traces[0].z![0];
    expect(row0.map((v) => v === null)).toEqual([false, false, false, false, false, false, false, false]);
    expect(row0[1]).toBeCloseTo(30, 9);
    expect(row0[2]).toBeCloseTo(30, 9);
    expect(row0[3]).toBeCloseTo(20, 9);
    // The two rows' fitted ranges overlap on one node only: every cell touches an extrapolated node, flat grey.
    expect(traces[0].surfacecolor!.flat().every((c) => c === 0)).toBe(true);
    // z range = the fitted vols (the 90 % wing does not flatten the plot).
    expect((hidden.layout as unknown as Scene).scene.zaxis.range![1]).toBeCloseTo(30 * 1.1, 9);
    expect((hidden.layout as unknown as Scene).scene.xaxis.range).toBeDefined();
    expect(getByTestId('eq-surface-3d')).toHaveAttribute('data-hidden', 'yes');
    expect(hidden.layout.uirevision).toBe(shown.layout.uirevision);
    // No region info: drawn as returned, said so.
    rerender(<GridSurface3D strikes={strikes} expiryLabels={expiryLabels} z={z} times={[0.0274, 0.0466]} regions={null} />);
    expect((last().data as Trace[]).map((t) => t.name)).toEqual(['returned grid']);
    expect((last().data as Trace[])[0].z!.flat().some((v) => v === null)).toBe(false);
    expect(getByTestId('eq-surface-caption')).toHaveTextContent('Fitted region unknown');
  });

  it('3D grid: extrapolated vols above 3 × the fitted max cap the vol axis, said in the caption', () => {
    const strikes = [2000, 2250, 2500, 2750, 3000];
    const z = [[0.4, 0.3, 0.2, 0.25, 1.5], [0.38, 0.29, 0.21, 0.24, 0.8]];
    const regions = fittedRegions(
      [{ expiry: '2026-11-20', usable: true }, { expiry: '2026-11-27', usable: true }],
      [{ expiry: '2026-11-20', strike: 2250 }, { expiry: '2026-11-20', strike: 2600 }, { expiry: '2026-11-27', strike: 2400 }, { expiry: '2026-11-27', strike: 2800 }],
    );
    type Scene = { scene: { zaxis: { range?: number[] } } };
    const { getByTestId } = render(<GridSurface3D strikes={strikes} expiryLabels={['2026-11-20', '2026-11-27']} z={z} times={[0.0274, 0.0466]} regions={regions} />);
    expect((last().layout as unknown as Scene).scene.zaxis.range![1]).toBeCloseTo(90, 9);
    expect(getByTestId('eq-surface-3d')).toHaveAttribute('data-vol-capped', 'yes');
    expect(getByTestId('eq-surface-caption')).toHaveTextContent('vol axis capped at 90.0%');
    expect(getByTestId('eq-surface-caption')).toHaveTextContent('extrapolated vols reach 150.0%');
  });

  it('the "Sampled Xs ago" pill ticks on its own (no page-wide re-render timer)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-08T12:00:00Z'));
    const at = Date.now();
    const { container } = render(<SampledAgo at={at} />);
    const t0 = container.textContent;
    act(() => { vi.advanceTimersByTime(65_000); });
    expect(container.textContent).not.toBe(t0);
  });
});
