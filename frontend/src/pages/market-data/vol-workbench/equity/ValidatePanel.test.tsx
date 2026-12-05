// Step 4 surface selection: what is selected on open, after a calibration,
// after a manual choice and after a save; labels and the mismatch line.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import ValidatePanel from './ValidatePanel';
import type { CalibrateResponse, SavedEquitySurface } from './types';

vi.mock('react-plotly.js', () => ({ default: () => null }));
vi.mock('../../../../lib/storage/curves', () => ({
  ensureCurvesLoaded: vi.fn().mockResolvedValue([]),
  getSavedCurves: vi.fn(() => []),
  refreshCurves: vi.fn().mockResolvedValue([]),
}));

const OTHER: SavedEquitySurface = {
  id: 'other-id',
  name: 'Other surface SVI',
  kind: 'SviVolSpec',
  provenance: { as_of_date: '2026-09-30', underlying_id: 'NDX_SYN' },
};
const MATCHING: SavedEquitySurface = {
  id: 'match-id',
  name: 'Index C eSSVI',
  kind: 'SsviVolSpec',
  provenance: { as_of_date: '2026-12-03', underlying_id: 'INDEX_C' },
};

const calibration = (tag: string): CalibrateResponse => ({
  request_id: `req-${tag}`,
  inputs: {} as CalibrateResponse['inputs'],
  result: { expiries: [] },
  save: [{ name: `INDEX_C Ssvi ${tag}`, kind: 'SsviVolSpec', payload: {} }],
});

type Props = Parameters<typeof ValidatePanel>[0];
const base: Props = {
  market: async () => ({ sheet: { kind: 'entity', id: 's' }, currency: 'USD', discountingCurveId: 'd', indices: [] }) as never,
  forwards: null,
  calibration: null,
  savedSurfaces: [OTHER, MATCHING],
  reloadSaved: () => {},
  sessionSaved: {},
  dividendCurveId: null,
  priceContext: { asOf: '2026-12-03', underlyingId: 'INDEX_C' },
};

const renderPanel = (props: Partial<Props> = {}) => {
  const all = { ...base, ...props };
  const view = render(<MemoryRouter><ValidatePanel {...all} /></MemoryRouter>);
  return {
    rerender: (next: Partial<Props>) => view.rerender(<MemoryRouter><ValidatePanel {...all} {...next} /></MemoryRouter>),
  };
};
const select = () => screen.getByTestId('eq-validate-surface') as HTMLSelectElement;

afterEach(cleanup);

describe('Validate surface selection', () => {
  it('selects nothing on open without a link or a calibration, and says why the buttons are off', async () => {
    renderPanel();
    await waitFor(() => expect(select().value).toBe(''));
    expect(screen.getByRole('option', { name: 'Choose a surface, or calibrate one in step 2' })).toBeInTheDocument();
    expect(screen.getByTestId('eq-run-validate')).toBeDisabled();
    expect(screen.getByTestId('eq-run-mc')).toBeDisabled();
    expect(screen.getByTestId('eq-validate-disabled-reason')).toHaveTextContent('Choose a surface, or calibrate one in step 2');
  });

  it('selects the surface a link names on open', async () => {
    renderPanel({ preselectId: 'other-id' });
    await waitFor(() => expect(select().value).toBe('saved:other-id'));
  });

  it('selects the surface just fitted after a calibration, replacing a saved surface chosen before', async () => {
    const view = renderPanel();
    fireEvent.change(select(), { target: { value: 'saved:other-id' } });
    expect(select().value).toBe('saved:other-id');
    view.rerender({ calibration: calibration('a') });
    await waitFor(() => expect(select().value).toBe('inline:0'));
    expect(screen.getByTestId('eq-run-validate')).toBeEnabled();
  });

  it('also replaces a linked surface after a calibration', async () => {
    const view = renderPanel({ preselectId: 'other-id' });
    await waitFor(() => expect(select().value).toBe('saved:other-id'));
    view.rerender({ preselectId: 'other-id', calibration: calibration('a') });
    await waitFor(() => expect(select().value).toBe('inline:0'));
  });

  it('keeps a manual choice made after the calibration until the next calibration', async () => {
    const cal = calibration('a');
    const view = renderPanel({ calibration: cal });
    await waitFor(() => expect(select().value).toBe('inline:0'));
    fireEvent.change(select(), { target: { value: 'saved:match-id' } });
    // Other prop changes (reloaded list, re-render) keep the choice.
    view.rerender({ calibration: cal, savedSurfaces: [OTHER, MATCHING] });
    view.rerender({ calibration: cal, sessionSaved: {} });
    expect(select().value).toBe('saved:match-id');
    view.rerender({ calibration: calibration('b') });
    await waitFor(() => expect(select().value).toBe('inline:0'));
  });

  it('selects the surface saved in this session', async () => {
    const cal = calibration('a');
    const saved: SavedEquitySurface = { id: 'new-id', name: cal.save[0].name, kind: 'SsviVolSpec', provenance: { as_of_date: '2026-12-03', underlying_id: 'INDEX_C' } };
    const view = renderPanel({ calibration: cal });
    await waitFor(() => expect(select().value).toBe('inline:0'));
    view.rerender({ calibration: cal, sessionSaved: { [cal.save[0].name]: 'new-id' }, savedSurfaces: [OTHER, MATCHING, saved] });
    await waitFor(() => expect(select().value).toBe('saved:new-id'));
  });

  it('clears an unsaved selection when the calibration is dropped', async () => {
    const view = renderPanel({ calibration: calibration('a') });
    await waitFor(() => expect(select().value).toBe('inline:0'));
    view.rerender({ calibration: null });
    await waitFor(() => expect(select().value).toBe(''));
  });
});

describe('Validate surface labels and mismatch', () => {
  it('shows the as-of date and underlying of each saved surface', () => {
    renderPanel();
    expect(screen.getByRole('option', { name: 'Other surface SVI · SviVolSpec · NDX_SYN · as of 2026-09-30' })).toBeInTheDocument();
  });

  it('warns before any request when the selected surface has another date or underlying', async () => {
    renderPanel();
    expect(screen.queryByTestId('eq-validate-surface-mismatch')).toBeNull();
    fireEvent.change(select(), { target: { value: 'saved:other-id' } });
    expect(screen.getByTestId('eq-validate-surface-mismatch')).toHaveTextContent(
      'This surface: dated 2026-09-30 (sheet 2026-12-03), underlying NDX_SYN (sheet INDEX_C). Validate may be refused.',
    );
    // Not blocking.
    expect(screen.getByTestId('eq-run-validate')).toBeEnabled();
    fireEvent.change(select(), { target: { value: 'saved:match-id' } });
    expect(screen.queryByTestId('eq-validate-surface-mismatch')).toBeNull();
  });
});
