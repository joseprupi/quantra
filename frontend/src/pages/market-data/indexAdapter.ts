// Indices through the shared entity editor.
//
// An index is identified by its ID (EURIBOR_6M, SOFR…): curves, curve sets
// and trades refer to it by that ID, so it is fixed after the first save and
// an index has no separate name. The editor URL uses the server row id.
import type { EntityAdapter } from '../../components/entity';
import { ApiError } from '../../lib/api/apiError';
import { businessIdProblem, isUuid } from '../../lib/ids';
import { collectIndexRefIds } from '../../lib/types';
import { getSavedCurves, refreshCurves } from '../../lib/storage/curves';
import {
  StoredIndexSpec,
  getIndexByUuid,
  indexStore,
  indexUuid,
  refreshIndices,
  restoreIndex,
} from '../../lib/storage/indices';

export interface IndexForm extends Omit<StoredIndexSpec, 'createdAt' | 'updatedAt'> {
  uuid?: string;
  createdAt?: string;
  updatedAt?: string;
}

export const INDEX_TYPE_LABEL: Record<string, string> = {
  IBOR: 'Term rate (IBOR)',
  Overnight: 'Overnight',
  Inflation: 'Inflation',
};

export function blankIndex(type: StoredIndexSpec['type'] = 'IBOR'): IndexForm {
  return {
    id: '',
    type,
    family: 'Euribor',
    tenor_number: 6,
    tenor_time_unit: 'Months',
    fixing_days: type === 'Inflation' ? 0 : 2,
    calendar: 'TARGET',
    business_day_convention: 'ModifiedFollowing',
    day_counter: type === 'Inflation' ? 'Actual365Fixed' : 'Actual360',
    end_of_month: false,
    overnight_name: 'ESTR',
    family_name: 'EU HICP',
    currency: 'EUR',
    frequency: 'Monthly',
    availability_lag: { n: 2, unit: 'Months' },
    observation_lag: { n: 3, unit: 'Months' },
    interpolated: true,
    revised: false,
    kind: 'ZeroInflation',
    description: '',
    fixings: [],
  };
}

/** The stored spec for a form: only the fields of its type. */
export function indexSpec(form: IndexForm): StoredIndexSpec {
  const t = form.type;
  const now = new Date().toISOString();
  return {
    id: form.id.trim(),
    type: t,
    family: t === 'IBOR' ? form.family : undefined,
    tenor_number: t === 'IBOR' ? form.tenor_number : undefined,
    tenor_time_unit: t === 'IBOR' ? form.tenor_time_unit : undefined,
    overnight_name: t === 'Overnight' ? form.overnight_name : undefined,
    family_name: t === 'Inflation' ? form.family_name : undefined,
    currency: form.currency || undefined,
    frequency: t === 'Inflation' ? form.frequency || 'Monthly' : undefined,
    availability_lag: t === 'Inflation' ? form.availability_lag ?? { n: 2, unit: 'Months' } : undefined,
    observation_lag: t === 'Inflation' ? form.observation_lag ?? { n: 3, unit: 'Months' } : undefined,
    interpolated: t === 'Inflation' ? form.interpolated ?? true : undefined,
    revised: t === 'Inflation' ? form.revised ?? false : undefined,
    kind: t === 'Inflation' ? form.kind || 'ZeroInflation' : undefined,
    underlying_zero_index_id: t === 'Inflation' && form.kind === 'YoYInflation' ? form.underlying_zero_index_id : undefined,
    fixing_days: t === 'Inflation' ? 0 : form.fixing_days ?? 2,
    calendar: form.calendar || 'TARGET',
    business_day_convention: t === 'Inflation' ? undefined : form.business_day_convention,
    day_counter: form.day_counter || (t === 'Inflation' ? 'Actual365Fixed' : 'Actual360'),
    end_of_month: t === 'IBOR' ? form.end_of_month : undefined,
    description: form.description?.trim() || undefined,
    fixings: (form.fixings ?? []).filter(f => f.date && Number.isFinite(f.value)),
    createdAt: form.createdAt ?? now,
    updatedAt: form.updatedAt ?? now,
  };
}

function toForm(spec: StoredIndexSpec): IndexForm {
  return { ...blankIndex(spec.type), ...spec, uuid: indexUuid(spec.id) };
}

/** What uses an index: curves whose instruments name it, inflation indices built on it. */
export async function indexUsers(index: { id: string }): Promise<string[]> {
  const curves = await refreshCurves().catch(() => getSavedCurves());
  const users = curves
    .filter(c => collectIndexRefIds((c.points ?? []) as never).includes(index.id) || c.inflation_curve?.index?.id === index.id)
    .map(c => `Curve “${c.name}”`);
  const indices = await indexStore.getAll();
  for (const other of indices) {
    if (other.underlying_zero_index_id === index.id) users.push(`Index “${other.id}”`);
  }
  return users;
}

const comparable = (f: IndexForm) => {
  const { createdAt: _c, updatedAt: _u, ...rest } = indexSpec(f);
  void _c;
  void _u;
  return rest;
};

export const indexAdapter: EntityAdapter<IndexForm> = {
  thing: 'index',
  listPath: '/indices',
  editorPath: uuid => `/indices/${uuid}`,
  getId: f => f.uuid,
  getName: f => f.id,
  setName: (f, name) => ({ ...f, id: name }),
  async load(key) {
    await refreshIndices();
    const spec = isUuid(key) ? getIndexByUuid(key) : await indexStore.getById(key);
    return spec ? toForm(spec) : null;
  },
  blank: () => blankIndex(),
  async create(form) {
    const spec = indexSpec(form);
    const all = await indexStore.getAll();
    if (all.some(i => i.id === spec.id)) {
      throw new ApiError({ code: 'duplicate_id', error: `An index with ID “${spec.id}” already exists. Choose another ID.` }, 409);
    }
    await indexStore.save(spec);
    const saved = await indexStore.getById(spec.id);
    return toForm(saved ?? spec);
  },
  async update(form) {
    const spec = indexSpec(form);
    await indexStore.save(spec);
    const saved = await indexStore.getById(spec.id);
    return toForm(saved ?? spec);
  },
  remove: f => indexStore.delete(f.id),
  restore: uuid => restoreIndex(uuid),
  copyName: name => (name ? `${name}_COPY` : ''),
  validate(form) {
    const problem = businessIdProblem(form.id, 'Index ID');
    if (problem) return problem;
    if (form.type === 'IBOR' && !(form.tenor_number && form.tenor_number > 0)) return 'Enter the tenor of the index.';
    if (form.type === 'Inflation' && form.kind === 'YoYInflation' && !form.underlying_zero_index_id?.trim()) {
      return 'A year-on-year index needs the zero index it is built on.';
    }
    return null;
  },
  comparable,
};
