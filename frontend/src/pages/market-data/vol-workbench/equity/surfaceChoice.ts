// Step 4 surface choice: labels for saved surfaces (as-of date and underlying
// from their provenance), the mismatch line shown before any request, and the
// calibrate table cells of step 2b.
import type { CalibrateResult, SavedEquitySurface, SurfaceExpiry } from './types';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

export function surfaceProvenance(s: SavedEquitySurface | undefined): { asOf?: string; underlying?: string } {
  const p = s?.provenance ?? {};
  return { asOf: str(p.as_of_date), underlying: str(p.underlying_id) };
}

/** "name · kind · underlying · as of date" (parts only when known). */
export function savedSurfaceLabel(s: SavedEquitySurface): string {
  const { asOf, underlying } = surfaceProvenance(s);
  return [s.name, s.kind, underlying, asOf ? `as of ${asOf}` : undefined].filter(Boolean).join(' · ');
}

/**
 * One line when the selected saved surface was fitted on another date or
 * underlying than the loaded sheet; null when it matches or nothing is known.
 */
export function surfaceMismatch(
  s: SavedEquitySurface | undefined,
  sheet: { asOf?: string; underlyingId?: string },
): string | null {
  if (!s) return null;
  const { asOf, underlying } = surfaceProvenance(s);
  const parts: string[] = [];
  if (asOf && sheet.asOf && asOf !== sheet.asOf) parts.push(`dated ${asOf} (sheet ${sheet.asOf})`);
  if (underlying && sheet.underlyingId && underlying !== sheet.underlyingId) {
    parts.push(`underlying ${underlying} (sheet ${sheet.underlyingId})`);
  }
  return parts.length > 0 ? `This surface: ${parts.join(', ')}. Validate may be refused.` : null;
}

/** Fit / action cell of the calibrate table. */
export function fitActionCell(e: SurfaceExpiry, svi: string): string {
  const parts = [
    svi,
    e.butterfly_action ?? '',
    (e.grid_points_filled ?? 0) > 0 ? `grid points filled ${e.grid_points_filled}` : '',
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  return e.usable ? 'fitted' : (e.dropped_reason ?? 'not fitted');
}

/** Calendar cell: the engine's action, "none" when there is nothing to report. */
export function calendarCell(e: SurfaceExpiry): string {
  const n = e.calendar_violations ?? 0;
  const action = e.calendar_action ?? (n === 0 ? 'none' : '');
  if (n > 0) return `${action ? `${action} ` : ''}(${n} violation${n === 1 ? '' : 's'})`;
  return action;
}

/**
 * The SVI note is redundant when the method is eSSVI and the eSSVI payload
 * came back: SVI parameters do not exist for that method.
 */
export function showSviNote(r: CalibrateResult): boolean {
  if (!r.vol_surface_spec_svi_note) return false;
  return !(r.method === 'Ssvi' && r.vol_surface_spec_ssvi && !r.vol_surface_spec_svi);
}
