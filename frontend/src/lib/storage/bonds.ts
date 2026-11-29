// Bonds storage — backend-backed: saved bond configs are rows
// in app.bonds_fixed / app.bonds_floating, marked `request.__wrapper__` so
// they coexist with (and stay distinct from) the save-graph rows in
// the same tables. The DataStore interface is unchanged for consumers; the
// business id stays the entity key and doubles as the backend row `name`.
import { generateId, DataStore } from './dataStore';
import { bondsFixed as bondsFixedApi, bondsFloating as bondsFloatingApi } from '../api/crud';
import { createWrappedStore, type StoredEntry, type WrappedStore } from './wrappedStore';

// Fixed Rate Bond saved configuration
export interface SavedFixedRateBond {
  id: string;
  name: string;
  description?: string;
  // Bond params
  settlementDays: number;
  faceAmount: number;
  couponRate: number;
  accrualDayCounter: string;
  paymentConvention: string;
  redemption: number;
  issueDate: string;
  effectiveDate: string;
  terminationDate: string;
  frequency: string;
  calendar: string;
  convention: string;
  dateGenerationRule: string;
  // Optional (older saved bonds lack them; the form defaults them).
  terminationDateConvention?: string;
  endOfMonth?: boolean;
  // Curve reference
  discountCurveId: string;
  // Yield params
  yieldDayCounter: string;
  yieldCompounding: string;
  yieldFrequency: string;
  // id↔uuid bridge. When persisted server-side via the CRUD surface,
  // appId holds the server-minted app.bonds_fixed UUID and appGraph the full
  // {bondId, curveSetId, curveIds} so re-saves PATCH and pricing switches to
  // the by-reference arm. Absent ⇒ inline.
  appId?: string;
  appGraph?: Record<string, unknown>;
  // Timestamps
  createdAt: string;
  updatedAt: string;
}

// Floating Rate Bond saved configuration
export interface SavedFloatingRateBond {
  id: string;
  name: string;
  description?: string;
  // Bond params
  settlementDays: number;
  faceAmount: number;
  spread: number;
  accrualDayCounter: string;
  paymentConvention: string;
  fixingDays: number;
  inArrears: boolean;
  redemption: number;
  issueDate: string;
  effectiveDate: string;
  terminationDate: string;
  frequency: string;
  calendar: string;
  convention: string;
  dateGenerationRule: string;
  // Optional (older saved bonds lack them; the form defaults them).
  terminationDateConvention?: string;
  endOfMonth?: boolean;
  // Floating bonds: the coupon frequency follows the index tenor (absent on older saves).
  frequencyFollowsIndex?: boolean;
  // Index — new: just a ref id
  indexRefId?: string;
  // Index params (legacy — kept for backward compat with existing saved data)
  indexPeriodNumber: number;
  indexPeriodTimeUnit: string;
  indexSettlementDays: number;
  indexCalendar: string;
  indexBusinessDayConvention: string;
  indexEndOfMonth: boolean;
  indexDayCounter: string;
  // Curve references
  discountCurveId: string;
  forecastCurveId: string;
  useSameCurve: boolean;
  // id↔uuid bridge. appId = the server-minted floating-bond UUID;
  // appGraph = {bondId, curveSetId, indexId, curveIds}. Present ⇒
  // by-reference pricing; absent ⇒ inline.
  appId?: string;
  appGraph?: Record<string, unknown>;
  // Timestamps
  createdAt: string;
  updatedAt: string;
}

// Trade stores (backend-backed, the same record model as every product).
type FormOf<T> = Omit<T, 'id' | 'name' | 'appId' | 'appGraph' | 'createdAt' | 'updatedAt'>;
export type FixedBondForm = FormOf<SavedFixedRateBond>;
export type FloatingBondForm = FormOf<SavedFloatingRateBond>;

export function deriveFixedBondName(form: FixedBondForm): string {
  const coupon = typeof form.couponRate === 'number' ? `${Number((form.couponRate * 100).toFixed(4))}%` : '';
  return `Fixed bond ${coupon} ${form.terminationDate ?? ''}`.replace(/\s+/g, ' ').trim();
}

export function deriveFloatingBondName(form: FloatingBondForm): string {
  const spread = typeof form.spread === 'number' ? `+${Number((form.spread * 10_000).toFixed(2))}bp` : '';
  return `Floating bond ${form.indexRefId ?? ''} ${spread} ${form.terminationDate ?? ''}`.replace(/\s+/g, ' ').trim();
}

export const fixedBondTradeStore = createWrappedStore<FixedBondForm>({
  client: bondsFixedApi,
  storageKey: 'quantra_fixed_bonds',
  deriveName: deriveFixedBondName,
});

export const floatingBondTradeStore = createWrappedStore<FloatingBondForm>({
  client: bondsFloatingApi,
  storageKey: 'quantra_floating_bonds',
  deriveName: deriveFloatingBondName,
});

/** The flat record view used by the backup and overview pages. */
function flatStore<T extends { id: string; name: string; createdAt: string; updatedAt: string }>(
  store: WrappedStore<FormOf<T>>,
): DataStore<T> {
  const toFlat = (e: StoredEntry<FormOf<T>>): T =>
    ({
      ...(e.request as object),
      id: e.id,
      name: e.name ?? store.deriveName(e.request),
      appId: e.appId,
      appGraph: e.appGraph,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    }) as unknown as T;
  return {
    async getAll() {
      return (await store.getAll()).map(toFlat);
    },
    async getById(id: string) {
      const e = await store.getById(id);
      return e ? toFlat(e) : null;
    },
    async save(item: T) {
      const { id, name, appId: _a, appGraph: _g, createdAt: _c, updatedAt: _u, ...form } = item as unknown as Record<string, unknown>;
      await store.save(form as FormOf<T>, { id: id as string, name: name as string });
    },
    async delete(id: string) {
      await store.delete(id);
    },
    async clear() {
      await store.clear();
    },
  };
}

export const fixedBondStore: DataStore<SavedFixedRateBond> = flatStore<SavedFixedRateBond>(fixedBondTradeStore);
export const floatingBondStore: DataStore<SavedFloatingRateBond> = flatStore<SavedFloatingRateBond>(floatingBondTradeStore);

// Re-export generateId
export { generateId };
