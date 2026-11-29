import { createWrappedStore, downloadJson, type StoredEntry, type SaveOptions } from './wrappedStore';
import { swapsInflation as swapsInflationApi } from '../api/crud';
import { datedFileName } from '../download';

export interface InflationSwapRequest {
  pricing?: {
    as_of_date?: string;
    settlement_date?: string;
    indices?: any[];
    curves?: any[];
    inflation_indices?: any[];
    inflation_curves?: any[];
    inflation?: {
      inflation_indices?: any[];
      inflation_curves?: any[];
    };
  };
  swaps?: any[];
  include_flows?: boolean;
}

const INFLATION_SWAPS_KEY = 'quantra_inflation_swaps';

export type StoredInflationSwap = StoredEntry<InflationSwapRequest>;

export function deriveInflationSwapName(request: InflationSwapRequest): string {
  const trade = request?.swaps?.[0] as any;
  const yoy = trade?.year_on_year_inflation_swap;
  const zc = trade?.zero_coupon_inflation_swap;
  const side = (yoy || zc)?.swap_type || 'Payer';
  const pricing = request?.pricing as Record<string, any> | undefined;
  const inflation = pricing?.inflation || {
    inflation_curves: pricing?.inflation_curves,
    inflation_indices: pricing?.inflation_indices,
  };
  const indexId =
    inflation?.inflation_indices?.[0]?.id ||
    inflation?.inflation_curves?.[0]?.id ||
    'Inflation';
  if (yoy) return `YoY ${side} ${indexId}`;
  return `ZC ${side} ${indexId}`;
}

export const inflationSwapStore = createWrappedStore<InflationSwapRequest>({
  client: swapsInflationApi,
  storageKey: INFLATION_SWAPS_KEY,
  deriveName: deriveInflationSwapName,
  // No side effects: the swap page references indices that already exist in
  // the index inflationSwapStore. The old onChange backfill re-saved every embedded index
  // on each read (a new index version per page load) and could overwrite a
  // user's edited index with an old embedded copy.
});

export async function getInflationSwaps(): Promise<StoredInflationSwap[]> {
  return inflationSwapStore.getAll();
}


export async function getInflationSwapEntryById(id: string): Promise<StoredInflationSwap | null> {
  return inflationSwapStore.getById(id);
}

export async function saveInflationSwap(request: InflationSwapRequest, opts?: SaveOptions): Promise<string> {
  return inflationSwapStore.save(request, opts);
}

export async function deleteInflationSwap(id: string): Promise<void> {
  return inflationSwapStore.delete(id);
}

export async function replaceInflationSwaps(items: Array<InflationSwapRequest | StoredInflationSwap>): Promise<void> {
  return inflationSwapStore.replaceAll(items);
}

export async function clearInflationSwaps(): Promise<void> {
  return inflationSwapStore.clear();
}

export function exportInflationSwaps(items: Array<InflationSwapRequest | StoredInflationSwap>) {
  downloadJson(datedFileName('inflation-swaps'), items);
}

export async function importInflationSwaps(file: File): Promise<StoredInflationSwap[]> {
  const text = await file.text();
  return inflationSwapStore.importJson(text);
}
