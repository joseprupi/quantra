// Credit curves through the shared entity editor.
//
// A credit curve has a business id (referenced by curve sets and CDS trades,
// so it cannot change once saved) and a display name (renamable). The editor
// URL uses the server row id, so any id is reachable.
import type { EntityAdapter } from '../../components/entity';
import { businessIdProblem, idFromName, isUuid } from '../../lib/ids';
import { getSavedCurveSets, refreshCurveSets } from '../../lib/storage/curveSets';
import {
  CreditCurvePoint,
  CreditCurveSpec,
  creditCurveUuid,
  deleteCreditCurve,
  getCreditCurveById,
  getCreditCurveByUuid,
  getCreditCurves,
  refreshCreditCurves,
  restoreCreditCurve,
  saveCreditCurve,
} from '../../lib/storage/creditCurves';
import { ApiError } from '../../lib/api/apiError';

export const SOURCE_LABEL: Record<string, string> = {
  flat: 'Flat hazard rate',
  manual: 'Par spreads',
  quote_book: 'Quote ids (not priceable)',
};

/** The form model: the stored spec plus the server row id once saved. */
export interface CreditCurveForm extends CreditCurveSpec {
  uuid?: string;
  /** Opened from a legacy row built from quote ids (shown as par spreads). */
  legacyQuoteIds?: boolean;
}

export function defaultCreditPoints(): CreditCurvePoint[] {
  return [
    { tenor_number: 1, tenor_time_unit: 'Years', spread: 0.008 },
    { tenor_number: 3, tenor_time_unit: 'Years', spread: 0.01 },
    { tenor_number: 5, tenor_time_unit: 'Years', spread: 0.012 },
  ];
}

function toForm(spec: CreditCurveSpec): CreditCurveForm {
  const legacy = spec.source === 'quote_book';
  return {
    ...spec,
    uuid: creditCurveUuid(spec.id),
    ...(legacy ? { source: 'manual' as const, legacyQuoteIds: true } : {}),
    points: spec.points?.length ? spec.points : spec.source === 'flat' ? [] : defaultCreditPoints(),
  };
}

function toSpec(form: CreditCurveForm): CreditCurveSpec {
  const { uuid: _u, legacyQuoteIds: _l, ...spec } = form;
  void _u;
  void _l;
  const base = { ...spec, id: spec.id.trim(), name: spec.name?.trim() || undefined };
  if (base.source === 'flat') {
    const { points: _p, ...flat } = base;
    void _p;
    return flat;
  }
  const { flat_hazard_rate: _f, ...manual } = base;
  void _f;
  return manual;
}

/** Names of the curve sets that use a credit curve. */
export async function creditCurveUsers(curve: { id: string }): Promise<string[]> {
  const sets = await refreshCurveSets().catch(() => getSavedCurveSets());
  return sets.filter(cs => (cs.credit_curve_ids ?? []).includes(curve.id)).map(cs => `Curve set “${cs.name}”`);
}

export const creditCurveAdapter: EntityAdapter<CreditCurveForm> = {
  thing: 'credit curve',
  listPath: '/credit-curves',
  editorPath: uuid => `/credit-curves/${uuid}`,
  getId: f => f.uuid,
  getName: f => f.name ?? '',
  setName: (f, name) => ({ ...f, name }),
  async load(key) {
    await refreshCreditCurves();
    // Older links used the business id; both are accepted.
    const spec = isUuid(key) ? getCreditCurveByUuid(key) : getCreditCurveById(decodeURIComponent(key));
    return spec ? toForm(spec) : null;
  },
  blank: () => ({
    id: '',
    name: '',
    currency: 'EUR',
    reference_entity: '',
    seniority: 'SeniorUnsecured',
    source: 'manual',
    recovery_rate: 0.4,
    flat_hazard_rate: 0.02,
    points: defaultCreditPoints(),
  }),
  // A copy gets its own ID (the ID is what curve sets and trades refer to).
  prepareCopy: (form, name) => {
    const taken = new Set(getCreditCurves().map(c => c.id));
    const base = idFromName(name, 'credit_curve');
    let id = base;
    for (let n = 2; taken.has(id); n += 1) id = `${base}_${n}`;
    return { ...form, uuid: undefined, id, name };
  },
  async create(form) {
    const spec = toSpec({ ...form, id: form.id.trim() || idFromName(form.name ?? '', 'credit_curve') });
    if (getCreditCurves().some(c => c.id === spec.id)) {
      throw new ApiError({ code: 'duplicate_id', error: `A credit curve with ID “${spec.id}” already exists. Choose another ID.` }, 409);
    }
    return toForm(await saveCreditCurve(spec));
  },
  async update(form) {
    return toForm(await saveCreditCurve(toSpec(form)));
  },
  remove: f => deleteCreditCurve(f.id),
  restore: uuid => restoreCreditCurve(uuid),
  validate(form) {
    if (!form.name?.trim()) return 'Enter a name.';
    const idProblem = businessIdProblem(form.id.trim() || idFromName(form.name, 'credit_curve'), 'ID');
    if (idProblem) return idProblem;
    if (!(form.recovery_rate >= 0 && form.recovery_rate < 1)) return 'Recovery must be between 0 % and 100 %.';
    if (form.source === 'flat') {
      if (!(typeof form.flat_hazard_rate === 'number' && form.flat_hazard_rate >= 0)) return 'Enter the flat hazard rate.';
      return null;
    }
    const points = form.points ?? [];
    if (points.length === 0) return 'Add at least one spread point.';
    if (points.some(p => !(p.tenor_number > 0))) return 'Every point needs a tenor above zero.';
    if (points.some(p => typeof p.spread !== 'number')) return 'Every point needs a spread.';
    return null;
  },
  comparable: f => toSpec(f),
};

/** Import a JSON file of credit curves (array or single object); additive. */
export async function importCreditCurveFile(file: File): Promise<{ created: number; present: number }> {
  let data: unknown;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error(`${file.name} is not valid JSON.`);
  }
  const items = (Array.isArray(data) ? data : [data]).filter(
    (x): x is CreditCurveSpec => !!x && typeof x === 'object' && typeof (x as CreditCurveSpec).id === 'string',
  );
  if (items.length === 0) throw new Error(`${file.name} has no credit curves (objects with an "id").`);
  await refreshCreditCurves();
  const existing = new Set(getCreditCurves().map(c => c.id));
  let created = 0;
  let present = 0;
  for (const item of items) {
    if (existing.has(item.id)) {
      present++;
      continue;
    }
    const problem = businessIdProblem(item.id);
    if (problem) throw new Error(`“${item.id}”: ${problem}`);
    await saveCreditCurve(item);
    created++;
  }
  return { created, present };
}
