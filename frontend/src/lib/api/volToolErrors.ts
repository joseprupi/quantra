/**
 * Human messages for the vol-tool routes' typed 422s
 * (`/v1/vol-surfaces/sample`, `/v1/calibrate-swaption-vol`,
 * `/v1/calibrate-swaption-model`). Branches on `code`, never on the prose;
 * `details` (cell coordinates, quote ids) are turned into labels the user
 * recognises (axis periods / strikes of the surface the cell belongs to).
 */
import type { VolSurfaceSpec } from '../storage/volSurfaces';
import type { Period } from '../types';
import type { ApiErrorEnvelope } from './types';

function periodLabel(p: Period | undefined): string | null {
  if (!p) return null;
  const u = p.unit === 'Months' ? 'M' : p.unit === 'Years' ? 'Y' : p.unit === 'Weeks' ? 'W' : 'D';
  return `${p.n}${u}`;
}

function strikeLabel(k: number | undefined, kind: 'Absolute' | 'SpreadFromATM'): string | null {
  if (k === undefined || !Number.isFinite(k)) return null;
  if (kind === 'Absolute') return `${(k * 100).toFixed(3)}%`;
  const bp = k * 10000;
  return Math.abs(bp) < 0.5 ? 'ATM' : `${bp >= 0 ? '+' : ''}${bp.toFixed(0)}bp`;
}

const FIELD_LABELS: Record<string, string> = {
  vols: 'vol',
  alpha: 'SABR alpha',
  beta: 'SABR beta',
  rho: 'SABR rho',
  nu: 'SABR nu',
  atm_forwards: 'ATM forward',
};

/** "vol at 1Y x 5Y, strike +50bp" for a grid cell of `surface` (raw coordinates when unknown). */
export function describeVolCell(
  field: string,
  cell: unknown,
  surface?: VolSurfaceSpec,
): string {
  const coords = Array.isArray(cell) ? cell.map((c) => Number(c)) : [];
  const what = FIELD_LABELS[field] ?? field;
  if (coords.length === 0) return what;
  const expiry = periodLabel(surface?.axes_expiries?.[coords[0]]);
  const tenor = coords.length >= 2 ? periodLabel(surface?.axes_tenors?.[coords[1]]) : null;
  const strikeKind = surface?.base?.shape === 'SmileCube3D' && surface.strike_kind === 'Absolute' ? 'Absolute' : 'SpreadFromATM';
  const strike = coords.length >= 3 ? strikeLabel(surface?.axes_strikes?.[coords[2]], strikeKind) : null;
  if (expiry && (coords.length < 2 || tenor) && (coords.length < 3 || strike)) {
    return `${what} at ${expiry}${tenor ? ` x ${tenor}` : ''}${strike ? `, strike ${strike}` : ''}`;
  }
  return `${what} cell [${coords.join(', ')}]`;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
}

/**
 * The message to show for a failed vol-tool call. `surfaces` lets cell
 * coordinates be labelled with the surface's own axes.
 */
export function describeVolToolError(
  envelope: ApiErrorEnvelope,
  surfaces: VolSurfaceSpec[] = [],
): string {
  const details = Array.isArray(envelope.details) ? envelope.details : [];
  const surfaceById = (id: unknown) => surfaces.find((s) => s.id === str(id));
  switch (envelope.code) {
    case 'vol_tool_quote_resolution_failed': {
      const lines = details.map((d) => {
        const qid = str(d.quote_id);
        const asOf = str(d.as_of);
        const on = asOf ? ` on ${asOf}` : '';
        switch (d.used_in) {
          case 'vol_surface_cell':
            return `Surface "${str(d.vol_surface)}": ${describeVolCell(str(d.field), d.cell, surfaceById(d.vol_surface))} is linked to quote ${qid}, which has no market-data value${on}.`;
          case 'vol_surface_base':
            return `Surface "${str(d.vol_surface)}": the base vol is linked to quote ${qid}, which has no market-data value${on}.`;
          case 'curve':
            return `A curve point is linked to quote ${qid}, which has no market-data value${on}.`;
          default:
            return `Quote ${qid} has no market-data value${on}.`;
        }
      });
      const head = lines.length > 0 ? lines.join(' ') : envelope.error;
      return `${head} Add the value for that date in Market Data (Quote Book or Import), pick another As-Of date, or replace the link with a number.`;
    }
    case 'vol_tool_surface_invalid_cell': {
      const lines = details.map((d) => {
        const where = d.cell !== undefined ? describeVolCell(str(d.field), d.cell, surfaceById(d.vol_surface)) : `grid ${str(d.field)}`;
        return `Surface "${str(d.vol_surface)}": ${where}: ${str(d.reason)}.`;
      });
      return `${lines.length > 0 ? lines.join(' ') : envelope.error} Fill every cell with a number or link it to a quote.`;
    }
    case 'vol_tool_surface_unsupported':
      return `This vol surface kind is not supported by the vol tools: ${envelope.error}`;
    case 'vol_tool_translation_failed':
      return `The curves or vol surface could not be prepared for the engine: ${envelope.error}`;
    case 'vol_tool_invalid_request':
      return `The request was rejected: ${envelope.error}`;
    case 'validation_error':
      return `The orchestrator rejected the request shape (a field it does not accept or a wrong type): ${envelope.error}`;
    default:
      return envelope.error;
  }
}
