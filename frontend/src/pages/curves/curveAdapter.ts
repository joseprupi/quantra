// Yield and inflation curves through the shared entity editor.
import type { EntityAdapter } from '../../components/entity';
import type { Curve } from '../../lib/types';
import { defaultCurveReferenceDate } from '../../lib/asOfDate';
import { cloneDefaultInflationCurve } from '../../lib/inflation-curves';
import { deleteCurve, generateId, getCurveById, getSavedCurves, refreshCurves, saveCurve } from '../../lib/storage/curves';
import { getSavedCurveSets, refreshCurveSets } from '../../lib/storage/curveSets';
import { curves as curvesApi } from '../../lib/api/crud';
import { unwrapResult } from '../../lib/api/apiError';
import { isUuid } from '../../lib/ids';
import { isValueCurvePoint } from '../../lib/types';

export type CurvePageMode = 'yield' | 'inflation';

export function blankCurve(mode: CurvePageMode): Curve {
  return {
    id: generateId(),
    name: '',
    description: undefined,
    currency: 'EUR',
    role: mode === 'inflation' ? 'inflation' : 'discount',
    day_counter: 'Actual365Fixed',
    interpolator: 'LogLinear',
    bootstrap_trait: 'Discount',
    reference_date: defaultCurveReferenceDate(),
    points: [],
    inflation_curve: mode === 'inflation' ? cloneDefaultInflationCurve('EUR') : undefined,
    createdAt: '',
    updatedAt: '',
  } as Curve;
}

/** What uses a curve: curve sets that reference it, curves discounted on it. */
export async function curveUsers(curve: Curve): Promise<string[]> {
  const [sets, curves] = await Promise.all([
    refreshCurveSets().catch(() => getSavedCurveSets()),
    refreshCurves().catch(() => getSavedCurves()),
  ]);
  const users = sets.filter(cs => (cs.curve_refs ?? []).some(r => r.curve_id === curve.id)).map(cs => `Curve set “${cs.name}”`);
  for (const c of curves) {
    if (c.id !== curve.id && c.discount_curve_id === curve.id) {
      users.push(`Curve “${c.name}” (discounts on it)`);
    }
  }
  return users;
}

export function curveAdapter(mode: CurvePageMode): EntityAdapter<Curve> {
  const listPath = mode === 'inflation' ? '/inflation-curves' : '/yield-curves';
  const thing = mode === 'inflation' ? 'inflation curve' : 'yield curve';
  return {
    thing,
    listPath,
    editorPath: id => `${listPath}/${id}`,
    getId: c => (isUuid(c.id) ? c.id : undefined),
    getName: c => c.name,
    setName: (c, name) => ({ ...c, name }),
    async load(id) {
      await refreshCurves();
      return getCurveById(id);
    },
    blank: () => blankCurve(mode),
    create: c => saveCurve({ ...c, id: generateId(), name: c.name.trim() }),
    update: c => saveCurve({ ...c, name: c.name.trim() }),
    remove: c => deleteCurve(c.id),
    async restore(id) {
      unwrapResult(await curvesApi.restore(id));
      await refreshCurves();
    },
    validate(c) {
      if (!c.name.trim()) return 'Enter a name.';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(c.reference_date ?? '')) return 'Enter the reference date.';
      if (c.role === 'inflation') {
        return (c.inflation_curve?.points?.length ?? 0) > 0 ? null : 'Add at least one inflation instrument.';
      }
      const points = c.points ?? [];
      const values = points.filter(isValueCurvePoint);
      if (values.length > 0) return values.length > 1 ? null : 'Add at least one value after the start value.';
      return points.length > 0 ? null : 'Add at least one instrument.';
    },
  };
}
