/**
 * Reading the market a saved trade prices on, so an editor can show it in its
 * pickers: the trade record's `sourceRefs` when present, else the references
 * inside the priced request (curve set, role-tagged or positional curve
 * references, credit curve, vol surface, model, index).
 */

import type { StoredSourceRefs } from '../../lib/storage/wrappedStore';
import { ensureCurveSetsLoaded, getCurveSetById } from '../../lib/storage/curveSets';
import { ensureCurvesLoaded, getCurveById } from '../../lib/storage/curves';
import type { Curve } from '../../lib/types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function pricingOf(priced: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const p = priced?.pricing;
  return p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
}

export function pricedString(priced: Record<string, unknown> | null | undefined, ...keys: string[]): string | null {
  const p = pricingOf(priced);
  for (const k of keys) {
    const v = p[k];
    if (typeof v === 'string' && v) return v;
  }
  return null;
}

export interface MarketSelection {
  curveSetId: string;
  /** role → curve id */
  curves: Record<string, string>;
}

/**
 * The selection a trade was saved with. `positionalRoles` names the roles of
 * untagged positional curve references (e.g. ['discount', 'forward']).
 */
export async function marketSelectionOf(
  sourceRefs: StoredSourceRefs | undefined,
  priced: Record<string, unknown> | null,
  positionalRoles: string[],
): Promise<MarketSelection> {
  await Promise.all([ensureCurvesLoaded(), ensureCurveSetsLoaded()]);
  const out: MarketSelection = { curveSetId: '', curves: {} };
  if (sourceRefs?.curves?.length) {
    for (const c of sourceRefs.curves) out.curves[c.role] = c.curveId;
    out.curveSetId = sourceRefs.curveSetId && getCurveSetById(sourceRefs.curveSetId) ? sourceRefs.curveSetId : '';
    return out;
  }
  const p = pricingOf(priced);
  const setId = pricedString(priced, 'curve_set_id', 'curveSetId');
  if (setId) {
    const cs = getCurveSetById(setId);
    if (cs) {
      out.curveSetId = setId;
      cs.curve_refs.forEach((ref, i) => {
        const role = ref.role || positionalRoles[i] || `curve${i}`;
        if (!out.curves[role]) out.curves[role] = ref.curve_id;
      });
    }
  }
  const list = Array.isArray(p.curves) ? (p.curves as Array<Record<string, unknown>>) : [];
  list.forEach((entry, i) => {
    const id = entry.curve_id ?? entry.curveId ?? entry.id;
    if (!isUuid(id)) return;
    const role = (typeof entry.role === 'string' && entry.role) || positionalRoles[i] || `curve${i}`;
    out.curves[role] = id;
  });
  for (const [role, keys] of Object.entries({
    discount: ['discount_curve_id', 'discountCurveId'],
    forward: ['forecast_curve_id', 'projection_curve_id'],
  })) {
    const id = pricedString(priced, ...keys);
    if (id && !out.curves[role]) out.curves[role] = id;
  }
  return out;
}

/** The saved curve behind an id, when it still exists. */
export function savedCurve(id: string | undefined | null): Curve | null {
  return id ? getCurveById(id) : null;
}

/** A priced-request curve entry: a reference to a saved curve, or the curve inline. */
export function curveRefOrInline(curve: Curve, inline: () => Record<string, unknown>): Record<string, unknown> {
  return isUuid(curve.id) && getCurveById(curve.id) ? { id: curve.id } : inline();
}
