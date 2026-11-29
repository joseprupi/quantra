// Curve sets through the shared entity editor: explicit Save, no row on New.
import type { EntityAdapter } from '../../components/entity';
import type { CurveSet } from '../../lib/types';
import { defaultCurveReferenceDate } from '../../lib/asOfDate';
import {
  deleteCurveSet,
  generateCurveSetId,
  getCurveSetById,
  refreshCurveSets,
  saveCurveSet,
} from '../../lib/storage/curveSets';
import { curveSets as curveSetsApi } from '../../lib/api/crud';
import { unwrapResult } from '../../lib/api/apiError';
import { isUuid } from '../../lib/ids';

const isSaved = (cs: CurveSet) => isUuid(cs.id);

export const curveSetAdapter: EntityAdapter<CurveSet> = {
  thing: 'curve set',
  listPath: '/curve-sets',
  editorPath: id => `/curve-sets/${id}`,
  getId: cs => (isSaved(cs) ? cs.id : undefined),
  getName: cs => cs.name,
  setName: (cs, name) => ({ ...cs, name }),
  async load(id) {
    await refreshCurveSets();
    return getCurveSetById(id);
  },
  blank: () => ({
    id: generateCurveSetId(),
    name: '',
    description: '',
    currency: 'EUR',
    as_of_date: defaultCurveReferenceDate(),
    curve_refs: [],
    credit_curve_ids: [],
    quote_ids: [],
    createdAt: '',
    updatedAt: '',
  }),
  create: cs => saveCurveSet({ ...cs, id: generateCurveSetId(), name: cs.name.trim() }),
  update: cs => saveCurveSet({ ...cs, name: cs.name.trim() }),
  remove: cs => deleteCurveSet(cs.id),
  async restore(id) {
    unwrapResult(await curveSetsApi.restore(id));
    await refreshCurveSets();
  },
  validate(cs) {
    if (!cs.name.trim()) return 'Enter a name.';
    // Empty = the set follows the header As-Of (the seeded sets roll daily).
    if (cs.as_of_date && !/^\d{4}-\d{2}-\d{2}$/.test(cs.as_of_date)) return 'Enter the as-of date as YYYY-MM-DD, or leave it empty to follow the header As-Of.';
    return null;
  },
  // Empty reference slots are not saved (a slot needs a curve).
  comparable: cs => ({ ...cs, id: undefined, curve_refs: (cs.curve_refs ?? []).filter(r => r.curve_id) }),
};
