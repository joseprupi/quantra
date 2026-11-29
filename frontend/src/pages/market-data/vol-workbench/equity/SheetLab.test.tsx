// Sheet lab with the orchestrator mocked: opening it runs forwards →
// calibrate → validate once (eSSVI, auto), a ↑ on a cell nudges one tick and
// reruns after the debounce on the EDITED sheet (inline), edits made during a
// run are queued into one next run (never two in flight), the diff and the
// labels. Synthetic fixtures only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import forwardsResult from './fixtures/synthetic_ndx_like_forwards_result.json';
import calibrateResult from './fixtures/synthetic_ndx_like_svi_calibrate_result.json';
import validateResult from './fixtures/synthetic_ndx_svi_validate_result.json';
import sheetExcerpt from './fixtures/synthetic_ndx_like_sheet_excerpt.json';

const { getMock, postMock, plots } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), plots: [] as Array<{ data: unknown; onHover?: (e: unknown) => void; onClick?: (e: unknown) => void; onUnhover?: () => void }> }));
vi.mock('react-plotly.js', () => ({
  default: (props: { data: unknown; onHover?: (e: unknown) => void; onClick?: (e: unknown) => void; onUnhover?: () => void }) => {
    plots.push(props);
    return null;
  },
}));
vi.mock('../../../../lib/api/orchestrator', () => ({ orchestratorGet: getMock, orchestratorPost: postMock }));

import SheetLab, { editedSheetBody, pickSurface } from './SheetLab';
import type { MarketSelection } from './equityVolApi';
import type { SheetResponse, SurfaceSaveBody } from './types';

const data: SheetResponse = {
  as_of_date: '2026-09-30',
  spot: { id: 'NDX_SYN_SPOT', kind: 'Price', value: 24000, quote_type: 'Curve' },
  sheet: sheetExcerpt,
  source: { file: 'synthetic.json', lines: sheetExcerpt.quotes.length, source: 'Quantra synthetic sheet generator', license: 'synthetic (Quantra)', licensed: false },
  licensed: false,
};
const selection = { kind: 'entity' as const, id: 'syn', name: 'Index C (RUT-like)', sheetKind: 'synthetic' as const, parsed: data };
const market = async (): Promise<MarketSelection> => ({ sheet: selection, currency: 'USD', discountingCurveId: 'disc-1' });
const inputs = { as_of_date: '2026-09-30', underlying_id: 'NDX_SYN', spot: 24000, discounting_curve: 'disc-1', dividend_curve: 'D', sheet: { licensed: false } };
const save: SurfaceSaveBody[] = [
  { name: 'grid', kind: 'BlackVolSpec', payload: { ...calibrateResult.vol_surface_spec.payload, provenance: { licensed: false } } },
  { name: 'svi', kind: 'SviVolSpec', payload: { ...calibrateResult.vol_surface_spec_svi.payload, provenance: { licensed: false } } },
];
const ok = <T,>(d: T) => ({ ok: true as const, data: d, duration_ms: 1 });

let calibrateGate: Promise<void> | null = null;
let calN = 0;
function route(path: string) {
  if (path === '/v1/calibrate-implied-forwards') return ok({ request_id: 'fwd', inputs, result: forwardsResult, dividend_curve: null });
  if (path === '/v1/calibrate-vol-surface') {
    calN += 1;
    return ok({ request_id: `cal-${calN}`, inputs, result: calibrateResult, save });
  }
  if (path === '/v1/validate-vol-surface') return ok({ request_id: 'val', inputs, result: validateResult });
  throw new Error(path);
}

const posts = (path: string) => postMock.mock.calls.filter(([p]) => p === path);
const firstCallAsk = () => screen.getByTestId(`lab-cell-0-call_ask`) as HTMLInputElement;

describe('SheetLab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    plots.length = 0;
    calN = 0;
    calibrateGate = null;
    postMock.mockImplementation(async (path: string) => {
      if (path === '/v1/calibrate-vol-surface' && calibrateGate) await calibrateGate;
      return route(path);
    });
  });
  afterEach(() => cleanup());

  it('picks the payload of the method', () => {
    expect(pickSurface(save, 'SviPerExpiry')?.name).toBe('svi');
    expect(pickSurface(save, 'AndreasenHuge')?.name).toBe('grid');
    expect(pickSurface(save, 'Ssvi')?.name).toBe('grid'); // no eSSVI payload here: the first one
  });

  it('runs on open, nudges a tick with ↑ and reruns on the edited sheet after the debounce', async () => {
    render(<MemoryRouter><SheetLab selection={selection} data={data} market={market} /></MemoryRouter>);
    expect(posts('/v1/calibrate-vol-surface')).toHaveLength(0); // closed: nothing runs
    fireEvent.click(screen.getByTestId('lab-open'));
    await waitFor(() => expect(posts('/v1/validate-vol-surface')).toHaveLength(1));
    expect(await screen.findByTestId('lab-timings')).toHaveTextContent('run 1');
    expect(screen.getByTestId('lab-kind')).toHaveTextContent('synthetic (Quantra)');
    const cal1 = posts('/v1/calibrate-vol-surface')[0][1];
    expect(cal1.method).toBe('Ssvi');
    expect(cal1.sheet.quotes).toHaveLength(sheetExcerpt.quotes.length);
    expect(cal1.forwards).toEqual(forwardsResult.expiries);
    const val1 = posts('/v1/validate-vol-surface')[0][1];
    expect(val1.checks).toEqual({ fit: true, arbitrage: true, simulation: false }); // no local vol grid in the loop
    expect(screen.getByTestId('lab-auto')).toBeChecked();

    const ask0 = sheetExcerpt.quotes[0].call_ask;
    const input = firstCallAsk();
    input.focus();
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    await waitFor(() => expect(firstCallAsk().value).toBe(String(Math.round((ask0 + 0.1) * 1e9) / 1e9)));
    expect(firstCallAsk()).toHaveAttribute('data-changed', 'yes');
    expect(screen.getByTestId('lab-edited-count')).toHaveTextContent('1');
    await waitFor(() => expect(posts('/v1/calibrate-vol-surface')).toHaveLength(2), { timeout: 2000 });
    const cal2 = posts('/v1/calibrate-vol-surface')[1][1];
    expect(cal2.sheet.quotes[0].call_ask).toBeCloseTo(ask0 + 0.1, 6);
    expect(cal2.sheet.quotes[1]).toEqual(sheetExcerpt.quotes[1]);
    expect(await screen.findByTestId('lab-diff')).toHaveTextContent('run 1 (baseline) → run 2');
    expect(screen.getByTestId('lab-diff-grid')).toHaveTextContent('max |Δvol| on the returned grid');
    expect(screen.getByTestId('licence-chip')).toHaveTextContent('edited in the lab');

    // Undo restores the loaded value and reruns.
    expect(screen.getByTestId('lab-summary')).toHaveTextContent('· edited');
    fireEvent.click(screen.getByTestId('lab-undo'));
    expect(firstCallAsk().value).toBe(String(ask0));
    // The run on the restored sheet is not labelled "edited".
    await waitFor(() => expect(screen.getByTestId('lab-timings')).toHaveTextContent('run 3'), { timeout: 2000 });
    expect(screen.getByTestId('lab-summary')).not.toHaveTextContent('· edited');
  });

  it('queues edits made during a run into ONE next run (never two in flight)', async () => {
    let release!: () => void;
    render(<MemoryRouter><SheetLab selection={selection} data={data} market={market} /></MemoryRouter>);
    fireEvent.click(screen.getByTestId('lab-open'));
    await waitFor(() => expect(posts('/v1/validate-vol-surface')).toHaveLength(1));

    calibrateGate = new Promise<void>((r) => { release = r; });
    fireEvent.keyDown(firstCallAsk(), { key: 'ArrowUp', shiftKey: true });
    await waitFor(() => expect(posts('/v1/calibrate-vol-surface')).toHaveLength(2), { timeout: 2000 });
    expect(screen.getByTestId('lab-charts')).toHaveAttribute('data-thinking', 'yes');
    // Two more edits while run 2 waits on the engine.
    fireEvent.keyDown(screen.getByTestId('lab-cell-1-put_bid'), { key: 'ArrowDown' });
    await new Promise((r) => setTimeout(r, 700));
    fireEvent.keyDown(screen.getByTestId('lab-cell-2-put_bid'), { key: 'ArrowDown' });
    await new Promise((r) => setTimeout(r, 700));
    expect(posts('/v1/calibrate-vol-surface')).toHaveLength(2);
    expect(screen.getByTestId('lab-queued')).toBeInTheDocument();
    calibrateGate = null;
    await act(async () => release());
    await waitFor(() => expect(posts('/v1/calibrate-vol-surface')).toHaveLength(3), { timeout: 2000 });
    await waitFor(() => expect(posts('/v1/validate-vol-surface')).toHaveLength(3));
    const cal3 = posts('/v1/calibrate-vol-surface')[2][1];
    expect(cal3.sheet.quotes[1].put_bid).not.toBe(sheetExcerpt.quotes[1].put_bid);
    expect(cal3.sheet.quotes[2].put_bid).not.toBe(sheetExcerpt.quotes[2].put_bid);
    await new Promise((r) => setTimeout(r, 800));
    expect(posts('/v1/calibrate-vol-surface')).toHaveLength(3);
  });

  it('a whole run over 3 s turns auto off: manual Recalibrate with the last timing', async () => {
    // Each performance.now() call advances 1.2 s: the run's three timings alone add up to ≥ 3.6 s.
    let clock = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1200));
    try {
      render(<MemoryRouter><SheetLab selection={selection} data={data} market={market} /></MemoryRouter>);
      fireEvent.click(screen.getByTestId('lab-open'));
      await waitFor(() => expect(posts('/v1/validate-vol-surface')).toHaveLength(1));
      await waitFor(() => expect(screen.getByTestId('lab-auto')).toBeDisabled());
      expect(screen.getByTestId('lab-auto-reason')).toHaveTextContent(/last run took \d+\.\d s \(auto only under 3 s\)/);
      fireEvent.keyDown(firstCallAsk(), { key: 'ArrowUp' });
      await new Promise((r) => setTimeout(r, 800));
      expect(posts('/v1/calibrate-vol-surface')).toHaveLength(1);
      fireEvent.click(screen.getByTestId('lab-recalibrate'));
      await waitFor(() => expect(posts('/v1/calibrate-vol-surface')).toHaveLength(2));
    } finally {
      spy.mockRestore();
    }
  });

  it('Andreasen-Huge is manual; the local vol scan is on demand', async () => {
    render(<MemoryRouter><SheetLab selection={selection} data={data} market={market} /></MemoryRouter>);
    fireEvent.click(screen.getByTestId('lab-open'));
    await waitFor(() => expect(posts('/v1/validate-vol-surface')).toHaveLength(1));
    fireEvent.change(screen.getByTestId('lab-method'), { target: { value: 'AndreasenHuge' } });
    expect(screen.getByTestId('lab-auto')).toBeDisabled();
    expect(screen.getByTestId('lab-auto-reason')).toHaveTextContent('manual only');
    fireEvent.keyDown(firstCallAsk(), { key: 'ArrowUp' });
    await new Promise((r) => setTimeout(r, 800));
    expect(posts('/v1/calibrate-vol-surface')).toHaveLength(1);
    expect(screen.getByTestId('lab-stale')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('lab-scan-grid'));
    await waitFor(() => expect(posts('/v1/validate-vol-surface')).toHaveLength(2));
    expect(posts('/v1/validate-vol-surface')[1][1].checks).toEqual({ fit: false, arbitrage: true, simulation: false, arbitrage_grid: true });

    fireEvent.click(screen.getByTestId('lab-recalibrate'));
    await waitFor(() => expect(posts('/v1/calibrate-vol-surface')).toHaveLength(2));
    expect(posts('/v1/calibrate-vol-surface')[1][1].method).toBe('AndreasenHuge');
  });

  it('the smile defaults to the first expiry the run fitted, and says when an expiry is not fitted', async () => {
    // The fit dropped the first sheet expiry (e.g. no usable forward there).
    const fit = { ...validateResult.fit, quotes: validateResult.fit.quotes.filter((q) => q.expiry === '2026-11-20') };
    postMock.mockImplementation(async (path: string) =>
      path === '/v1/validate-vol-surface' ? ok({ request_id: 'val', inputs, result: { ...validateResult, fit } }) : route(path),
    );
    render(<MemoryRouter><SheetLab selection={selection} data={data} market={market} /></MemoryRouter>);
    fireEvent.click(screen.getByTestId('lab-open'));
    expect(await screen.findByText('2026-11-20', { selector: 'b' })).toBeInTheDocument();
    expect(screen.queryByTestId('lab-smile-not-fitted')).toBeNull();
    fireEvent.change(screen.getByTestId('lab-expiry'), { target: { value: '2026-10-16' } });
    expect(await screen.findByTestId('lab-smile-not-fitted')).toHaveTextContent('2026-10-16 is not in this run');
  });

  it('the 3D surface drives the smile and the grid: hover previews, click locks, filters, selects + focuses the nearest-strike row', async () => {
    const rafs: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { rafs.push(cb); return rafs.length; });
    try {
      render(<MemoryRouter><SheetLab selection={selection} data={data} market={market} /></MemoryRouter>);
      fireEvent.click(screen.getByTestId('lab-open'));
      const controls = await screen.findByTestId('lab-surface-controls');
      expect(controls).toHaveAttribute('data-locked', 'no');
      type Trace = { name: string; y?: number[] };
      const surfaceProps = () => [...plots].reverse().find((p) => p.onClick && (p.data as Array<{ type?: string }>).some((t) => t.type === 'surface'))!;
      const times = (surfaceProps().data as Trace[])[0].y!;
      // Hover near the second row (2026-11-20): the smile previews it after the frame, nothing locks.
      act(() => surfaceProps().onHover!({ points: [{ x: 24000, y: times[1] + 0.001 }] }));
      act(() => { rafs.splice(0).forEach((cb) => cb(0)); });
      expect(screen.getByText('2026-11-20', { selector: 'b' })).toBeInTheDocument();
      expect((surfaceProps().data as Trace[]).map((t) => t.name)).toContain('selected expiry');
      // Leaving the surface ends the preview.
      act(() => surfaceProps().onUnhover!());
      // Click near the first row (2026-10-16) at K 17,350: locks, filters the grid, selects K 17,400 (nearest).
      act(() => surfaceProps().onClick!({ points: [{ x: 17350, y: times[0] }] }));
      expect(screen.getByTestId('lab-surface-controls')).toHaveAttribute('data-locked', 'yes');
      expect(screen.getByTestId('lab-expiry')).toHaveValue('2026-10-16');
      const want = sheetExcerpt.quotes.findIndex((q) => q.expiry === '2026-10-16' && q.strike === 17400);
      expect(want).toBeGreaterThanOrEqual(0);
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId(`lab-cell-${want}-call_bid`)));
      expect(document.querySelector(`[data-row="${want}"]`)!.className).toContain('outline');
      expect((surfaceProps().data as Trace[]).map((t) => t.name)).toEqual(expect.arrayContaining(['selected expiry', 'selected strike']));
      // Locked: hovering no longer moves the smile; "follow hover" unlocks.
      act(() => surfaceProps().onHover!({ points: [{ x: 24000, y: times[1] }] }));
      act(() => { rafs.splice(0).forEach((cb) => cb(0)); });
      expect(screen.getByText('2026-10-16', { selector: 'b' })).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('lab-follow-hover'));
      expect(screen.getByTestId('lab-surface-controls')).toHaveAttribute('data-locked', 'no');
    } finally {
      raf.mockRestore();
    }
  });

  it('saves the edited sheet as a new option sheet (kind edited, note with the edit count)', async () => {
    postMock.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path === '/v1/option-sheets') return ok({ id: 'e1', name: body.name, kind: 'edited' });
      return route(path);
    });
    const entity = { ...selection, filter: { max_relative_spread: 0.15 } };
    render(<MemoryRouter><SheetLab selection={entity} data={data} market={market} /></MemoryRouter>);
    fireEvent.click(screen.getByTestId('lab-open'));
    await waitFor(() => expect(posts('/v1/validate-vol-surface')).toHaveLength(1));
    expect(screen.getByTestId('lab-save-sheet')).toBeDisabled(); // nothing edited yet
    fireEvent.keyDown(firstCallAsk(), { key: 'ArrowUp' });
    await waitFor(() => expect(screen.getByTestId('lab-save-sheet')).toBeEnabled());
    fireEvent.click(screen.getByTestId('lab-save-sheet'));
    expect(screen.getByTestId('lab-save-sheet-name')).toHaveValue('Index C (RUT-like) (edited)');
    fireEvent.click(screen.getByTestId('lab-save-sheet-confirm'));
    await waitFor(() => expect(posts('/v1/option-sheets')).toHaveLength(1));
    const body = posts('/v1/option-sheets')[0][1];
    expect(body.kind).toBe('edited');
    expect(body.name).toBe('Index C (RUT-like) (edited)');
    expect(body.provenance.note).toBe('edited in the Sheet lab from Index C (RUT-like) (1 edit)');
    expect(body.filter).toEqual({ max_relative_spread: 0.15, min_quotes_per_expiry: undefined });
    expect(body.from_parse.sheet.quotes[0].call_ask).toBeCloseTo(sheetExcerpt.quotes[0].call_ask + 0.1, 6);
    expect(body.from_parse.licensed).toBe(false);
    expect(await screen.findByTestId('lab-saved-sheet')).toHaveTextContent('saved as Index C (RUT-like) (edited)');
  });

  it('a licensed sheet cannot be saved from the lab', async () => {
    const licensed = { ...data, licensed: true, source: { ...data.source, licensed: true } };
    render(<MemoryRouter><SheetLab selection={{ kind: 'pasted', parsed: licensed }} data={licensed} market={market} /></MemoryRouter>);
    fireEvent.click(screen.getByTestId('lab-open'));
    await waitFor(() => expect(posts('/v1/validate-vol-surface')).toHaveLength(1));
    expect(screen.queryByTestId('lab-save-sheet')).toBeNull();
    expect(screen.getByTestId('lab-save-licensed')).toBeInTheDocument();
  });

  it('edited-sheet body: the origin of a pasted sheet', () => {
    const body = editedSheetBody({ name: 'x', selection: { kind: 'pasted', parsed: data }, data, edited: data.sheet, edits: 3 });
    expect(body.provenance?.note).toBe('edited in the Sheet lab from pasted sheet NDX_SYN 2026-09-30 (3 edits)');
    expect(body.filter).toBeUndefined();
    expect(body.discount_curve_id).toBeUndefined();
    expect(body.dividend_curve_id).toBeUndefined();
    expect((body as unknown as Record<string, unknown>).rates).toBeUndefined();
  });

  it('edited-sheet body: a saved sheet keeps its curve references and filter', () => {
    const selection = {
      kind: 'entity' as const,
      id: 's1',
      name: 'Index B (NDX-like)',
      sheetKind: 'synthetic' as const,
      parsed: data,
      discountCurveId: 'c-usd',
      dividendCurveId: 'c-div',
      filter: { max_relative_spread: 0.15 },
    };
    const body = editedSheetBody({ name: 'x', selection, data, edited: data.sheet, edits: 1 });
    expect(body.discount_curve_id).toBe('c-usd');
    expect(body.dividend_curve_id).toBe('c-div');
    expect((body as unknown as Record<string, unknown>).rates).toBeUndefined();
    expect(body.filter).toEqual({ max_relative_spread: 0.15, min_quotes_per_expiry: undefined });
    expect(body.provenance?.source).toBeTruthy();
    expect(body.provenance?.license).toBeTruthy();
  });
});
