// The shared entity editor/list wiring of the three commodity entities.
import type { EntityAdapter } from '../../../components/entity';
import { getAsOfDate } from '../../../lib/asOfDate';
import * as crud from '../../../lib/api/crud';
import { orchestratorGet } from '../../../lib/api/orchestrator';
import { unwrapResult } from '../../../lib/api/apiError';
import { COMMODITY_CURVES_PATH, COMMODITY_SPOT_PRICES_PATH } from '../../../lib/api/commodities';
import { blankCurveForm, buildBlocker, curveBodyFromForm, curveFormFromApi, type CommodityCurveForm } from './curveForm';
import { blankSpotForm, spotBlocker, spotBodyFromForm, spotFormFromApi, type SpotPriceForm } from './spotForm';

const ENTITY_LABEL: Record<string, string> = {
  commodity_swap: 'Commodity swap',
  commodity_curve: 'Commodity curve',
  commodity_spot_price: 'Spot price',
};

/** What refers to an entity (`GET {path}/{id}/dependents`), as "Commodity swap “X”". */
export async function dependentNames(entityPath: string, id: string | undefined): Promise<string[]> {
  if (!id) return [];
  try {
    const res = unwrapResult(await orchestratorGet<{ items: Array<{ entity: string; name: string }> }>(`${entityPath}/${encodeURIComponent(id)}/dependents`, { quiet: true }));
    return res.items.map(d => `${ENTITY_LABEL[d.entity] ?? d.entity} “${d.name}”`);
  } catch {
    return [];
  }
}

/** Every row of an entity list (all pages). */
export async function listAll<T>(client: crud.NamedCrudClient<unknown, unknown, unknown, { items?: T[]; page?: { has_more?: boolean } }>): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; offset < 10_000; offset += 200) {
    const page = unwrapResult(await client.list({ limit: 200, offset }));
    out.push(...(page.items ?? []));
    if (!page.page?.has_more) break;
  }
  return out;
}

export const commodityCurveAdapter: EntityAdapter<CommodityCurveForm> = {
  thing: 'commodity curve',
  listPath: '/commodity-curves',
  editorPath: id => `/commodity-curves/${id}`,
  getId: f => f.id,
  getName: f => f.name,
  setName: (f, name) => ({ ...f, name }),
  async load(id) {
    const res = await crud.commodityCurves.get(id);
    if (!res.ok && res.httpStatus === 404) return null;
    return curveFormFromApi(unwrapResult(res));
  },
  blank: () => blankCurveForm(getAsOfDate()),
  prepareCopy: (f, name) => ({ ...f, id: undefined, name }),
  async create(f, { reason }) {
    return curveFormFromApi(unwrapResult(await crud.commodityCurves.create(curveBodyFromForm(f), { changeReason: reason })));
  },
  async update(f, _saved, { reason }) {
    return curveFormFromApi(unwrapResult(await crud.commodityCurves.patch(f.id!, curveBodyFromForm(f), { changeReason: reason })));
  },
  async remove(f) {
    unwrapResult(await crud.commodityCurves.delete(f.id!));
  },
  restore: async id => unwrapResult(await crud.commodityCurves.restore(id)),
  validate: f => (f.name.trim() ? buildBlocker(f) : 'Enter a name.'),
  comparable: f => curveBodyFromForm(f),
};

export const spotPriceAdapter: EntityAdapter<SpotPriceForm> = {
  thing: 'spot price',
  listPath: '/commodity-spot-prices',
  editorPath: id => `/commodity-spot-prices/${id}`,
  getId: f => f.id,
  getName: f => f.name,
  setName: (f, name) => ({ ...f, name }),
  async load(id) {
    const res = await crud.commoditySpotPrices.get(id);
    if (!res.ok && res.httpStatus === 404) return null;
    return spotFormFromApi(unwrapResult(res));
  },
  blank: () => blankSpotForm(getAsOfDate()),
  prepareCopy: (f, name) => ({ ...f, id: undefined, name }),
  async create(f, { reason }) {
    return spotFormFromApi(unwrapResult(await crud.commoditySpotPrices.create(spotBodyFromForm(f), { changeReason: reason })));
  },
  async update(f, _saved, { reason }) {
    return spotFormFromApi(unwrapResult(await crud.commoditySpotPrices.patch(f.id!, spotBodyFromForm(f), { changeReason: reason })));
  },
  async remove(f) {
    unwrapResult(await crud.commoditySpotPrices.delete(f.id!));
  },
  restore: async id => unwrapResult(await crud.commoditySpotPrices.restore(id)),
  validate: f => (f.name.trim() ? spotBlocker(f) : 'Enter a name.'),
  comparable: f => spotBodyFromForm(f),
};

export { COMMODITY_CURVES_PATH, COMMODITY_SPOT_PRICES_PATH };
