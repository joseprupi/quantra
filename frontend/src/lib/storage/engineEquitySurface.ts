// Which `app.vol_surfaces` rows hold an equity surface in the ENGINE's shape
// (what /v1/calibrate-vol-surface returns: `SviVolSpec` / `SsviVolSpec`
// slices, or a `BlackVolSpec` grid not written by the portal's editor, which
// always stores a `local_id`).
const GRID_SHAPES = new Set(['SmileCube3D', 'AtmMatrix2D']);

export function isEngineEquitySurfaceRow(row: { kind?: string | null; payload?: unknown }): boolean {
  const kind = row.kind ?? '';
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  if (kind === 'SviVolSpec' || kind === 'SsviVolSpec') return true;
  if (kind !== 'BlackVolSpec') return false;
  if (payload.local_id !== undefined) return false;
  const base = (payload.base ?? {}) as Record<string, unknown>;
  return GRID_SHAPES.has(String(base.shape ?? '')) || payload.provenance !== undefined;
}
