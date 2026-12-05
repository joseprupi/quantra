import { describe, expect, it } from 'vitest';
import { calendarCell, fitActionCell, savedSurfaceLabel, showSviNote } from './surfaceChoice';
import type { CalibrateResult, SurfaceExpiry } from './types';

const exp = (e: Partial<SurfaceExpiry>): SurfaceExpiry => ({ expiry: '2027-01-15', usable: true, ...e }) as SurfaceExpiry;

describe('calibrate table cells', () => {
  it('shows "fitted" when nothing was filled and nothing else is reported', () => {
    expect(fitActionCell(exp({ grid_points_filled: 0 }), '')).toBe('fitted');
    expect(fitActionCell(exp({}), '')).toBe('fitted');
  });

  it('mentions filled grid points only above 0', () => {
    expect(fitActionCell(exp({ grid_points_filled: 3 }), '')).toBe('grid points filled 3');
    expect(fitActionCell(exp({ grid_points_filled: 0, butterfly_action: 'none' }), 'a 1')).toBe('a 1 · none');
  });

  it("keeps the engine's reason for an expiry with no forward", () => {
    expect(fitActionCell(exp({ usable: false, dropped_reason: 'no put-call pair', grid_points_filled: 0 }), '')).toBe('no put-call pair');
  });

  it('writes the calendar cell the same way on every row', () => {
    expect(calendarCell(exp({ calendar_violations: 0 }))).toBe('none');
    expect(calendarCell(exp({ calendar_action: 'none', calendar_violations: 0 }))).toBe('none');
    expect(calendarCell(exp({}))).toBe('none');
    expect(calendarCell(exp({ calendar_action: 'refit', calendar_violations: 2 }))).toBe('refit (2 violations)');
    expect(calendarCell(exp({ calendar_violations: 1 }))).toBe('(1 violation)');
  });
});

describe('SVI note', () => {
  const r = (x: Partial<CalibrateResult>): CalibrateResult => ({ expiries: [], ...x });
  it('is hidden for eSSVI when the eSSVI payload came back', () => {
    expect(showSviNote(r({ method: 'Ssvi', vol_surface_spec_svi_note: 'n', vol_surface_spec_ssvi: { id: 'x', payload_type: 'SsviVolSpec', payload: {} } }))).toBe(false);
  });
  it('is shown otherwise', () => {
    expect(showSviNote(r({ method: 'SviPerExpiry', vol_surface_spec_svi_note: 'n' }))).toBe(true);
    expect(showSviNote(r({ method: 'Ssvi', vol_surface_spec_svi_note: 'n' }))).toBe(true);
    expect(showSviNote(r({ method: 'Ssvi' }))).toBe(false);
  });
});

describe('saved surface label', () => {
  it('leaves out unknown parts', () => {
    expect(savedSurfaceLabel({ id: '1', name: 'S', kind: 'SviVolSpec' })).toBe('S · SviVolSpec');
  });
});
