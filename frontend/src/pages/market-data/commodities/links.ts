// What the price rows of a commodity curve need to show links: the series
// catalogue and, from the last build, the value read or missing per row
// (keyed by the row's body field, `contract.months[3]` / `average_quotes[0]`).
import type { MissingLinkedQuote, ResolvedPriceQuote } from '../../../lib/api/commodities';
import type { CommoditySeriesState } from './useCommoditySeries';

export interface LinkContext {
  series: CommoditySeriesState;
  currency: string;
  contract: string;
  resolved: Map<string, ResolvedPriceQuote>;
  missing: Map<string, MissingLinkedQuote>;
}

export const monthField = (i: number): string => `contract.months[${i}]`;
export const averageField = (i: number): string => `average_quotes[${i}]`;

/** Per-row maps from the build: values read (only for a build of the current draft) and links without a value. */
export function linkMaps(resolved: ResolvedPriceQuote[] | undefined | null, missing: MissingLinkedQuote[] | null): Pick<LinkContext, 'resolved' | 'missing'> {
  return {
    resolved: new Map((resolved ?? []).map(q => [q.field, q])),
    missing: new Map((missing ?? []).filter(m => m.field).map(m => [m.field as string, m])),
  };
}
