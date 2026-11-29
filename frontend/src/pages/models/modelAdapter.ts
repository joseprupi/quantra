// Swaption (Hull-White) models through the shared entity editor.
import type { EntityAdapter } from '../../components/entity';
import { ApiError } from '../../lib/api/apiError';
import { businessIdProblem, isUuid } from '../../lib/ids';
import {
  deleteSwaptionModel,
  getSwaptionModelById,
  getSwaptionModelByUuid,
  getSwaptionModels,
  refreshSwaptionModels,
  restoreSwaptionModel,
  saveSwaptionModel,
  swaptionModelUuid,
  type SwaptionModelRecord,
} from '../../lib/storage/swaptionModels';
import { todayIso } from '../../lib/time';

/** A model being edited: the calibrated record, or a draft with no fit yet. */
export type ModelForm = Partial<SwaptionModelRecord> & { id: string; uuid?: string };

const toForm = (r: SwaptionModelRecord): ModelForm => ({ ...r, uuid: swaptionModelUuid(r.id) });

function toRecord(f: ModelForm): SwaptionModelRecord {
  const { uuid: _u, ...rest } = f;
  void _u;
  const now = new Date().toISOString();
  return { ...(rest as SwaptionModelRecord), kind: 'HullWhiteLattice', createdAt: rest.createdAt || now, updatedAt: now };
}

export const modelAdapter: EntityAdapter<ModelForm> = {
  thing: 'model',
  listPath: '/models/swaption',
  editorPath: uuid => `/models/swaption/${uuid}`,
  getId: f => f.uuid,
  getName: f => f.id,
  setName: (f, id) => ({ ...f, id }),
  async load(key) {
    await refreshSwaptionModels();
    const r = isUuid(key) ? getSwaptionModelByUuid(key) : getSwaptionModelById(key);
    return r ? toForm(r) : null;
  },
  blank: () => ({ id: `hw_model_${todayIso().replace(/-/g, '')}` }),
  async create(f) {
    if (getSwaptionModels().some(m => m.id === f.id.trim())) {
      throw new ApiError({ code: 'duplicate_id', error: `A model with ID “${f.id.trim()}” already exists. Choose another ID.` }, 409);
    }
    return toForm(await saveSwaptionModel(toRecord({ ...f, id: f.id.trim() })));
  },
  update: async f => toForm(await saveSwaptionModel(toRecord(f))),
  remove: f => deleteSwaptionModel(f.id),
  restore: uuid => restoreSwaptionModel(uuid),
  copyName: id => `${id}_copy`,
  validate(f) {
    const problem = businessIdProblem(f.id, 'Model ID');
    if (problem) return problem;
    if (typeof f.hw_a !== 'number' || typeof f.hw_sigma !== 'number') return 'Calibrate the model before saving it.';
    return null;
  },
};
