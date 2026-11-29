// IR Swap storage — backed by the shared wrapped store so each saved
// swap carries a user-editable name plus stable UUID.
import { createWrappedStore, downloadJson, type StoredEntry, type SaveOptions } from './wrappedStore';
import { swapsIr as swapsIrApi } from '../api/crud';
import { datedFileName } from '../download';

export interface IrSwapRequest {
  pricing?: {
    as_of_date?: string;
    settlement_date?: string;
    indices?: any[];
    curves?: any[];
    quotes?: any[];
  };
  swaps?: any[];
  include_flows?: boolean;
}

const IR_SWAPS_KEY = 'quantra_ir_swaps';

export type StoredSwap = StoredEntry<IrSwapRequest>;

export function deriveIrSwapName(request: IrSwapRequest): string {
  const item = (request?.swaps?.[0] as any)?.vanilla_swap ?? {};
  const side = item?.swap_type || 'Payer';
  const indexId = item?.floating_leg?.index?.id || 'index';
  const rate = typeof item?.fixed_leg?.rate === 'number' ? ` ${Number((item.fixed_leg.rate * 100).toFixed(4))}%` : '';
  const end = item?.fixed_leg?.schedule?.termination_date ? ` ${item.fixed_leg.schedule.termination_date}` : '';
  return `${side} swap${rate} vs ${indexId}${end}`;
}

export const irSwapStore = createWrappedStore<IrSwapRequest>({
  client: swapsIrApi,
  storageKey: IR_SWAPS_KEY,
  deriveName: deriveIrSwapName,
});

export async function getIrSwaps(): Promise<StoredSwap[]> {
  return irSwapStore.getAll();
}


export async function getIrSwapEntryById(id: string): Promise<StoredSwap | null> {
  return irSwapStore.getById(id);
}

export async function saveIrSwap(request: IrSwapRequest, opts?: SaveOptions): Promise<string> {
  return irSwapStore.save(request, opts);
}

export async function deleteIrSwap(id: string): Promise<void> {
  return irSwapStore.delete(id);
}

export async function clearIrSwaps(): Promise<void> {
  return irSwapStore.clear();
}

export async function replaceIrSwaps(items: Array<IrSwapRequest | StoredSwap>): Promise<void> {
  return irSwapStore.replaceAll(items);
}

export function exportIrSwaps(items: Array<IrSwapRequest | StoredSwap>) {
  downloadJson(datedFileName('ir-swaps'), items);
}

export async function importIrSwaps(file: File): Promise<StoredSwap[]> {
  const text = await file.text();
  return irSwapStore.importJson(text);
}
