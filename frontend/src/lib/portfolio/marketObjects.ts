/**
 * The market objects a snapshot can pin, per kind: label, where it opens in
 * the portal, and how to list the caller's live objects (id, name, current
 * version, date). Used by "New snapshot" (pick items) and by the snapshot
 * detail (names and links of the pinned items).
 */
import { unwrapResult } from '../api/apiError';
import { orchestratorGet } from '../api/orchestrator';
import type { SnapshotItemKind } from '../api/portfolio';

export interface MarketObjectRow {
  kind: SnapshotItemKind;
  id: string;
  name: string;
  version?: number | null;
  /** The object's own date (reference / as-of date), when it has one. */
  date?: string | null;
  href?: string;
}

interface KindInfo {
  label: string;
  plural: string;
  apiPath: string;
  href?: (id: string) => string;
  date?: (row: Record<string, unknown>) => string | null;
  name?: (row: Record<string, unknown>) => string;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

export const MARKET_OBJECT_KINDS: Record<SnapshotItemKind, KindInfo> = {
  curve_set: { label: 'Curve set', plural: 'Curve sets', apiPath: '/v1/curve-sets', href: id => `/curve-sets/${id}`, date: r => str(r.reference_date) ?? str(r.as_of) },
  curve: { label: 'Curve', plural: 'Curves', apiPath: '/v1/curves', href: id => `/curves/${id}`, date: r => str(r.reference_date) },
  vol_surface: { label: 'Vol surface', plural: 'Vol surfaces', apiPath: '/v1/vol-surfaces', href: id => `/vol-surfaces/${encodeURIComponent(id)}`, date: r => str(r.reference_date) },
  credit_curve: { label: 'Credit curve', plural: 'Credit curves', apiPath: '/v1/credit-curves', href: id => `/credit-curves/${id}`, date: r => str(r.reference_date) },
  index: { label: 'Index', plural: 'Indices', apiPath: '/v1/indices', href: id => `/indices/${id}` },
  swaption_model: { label: 'Swaption model', plural: 'Swaption models', apiPath: '/v1/swaption-models', href: id => `/models/swaption/${id}` },
  commodity_curve: { label: 'Commodity curve', plural: 'Commodity curves', apiPath: '/v1/commodity-curves', href: id => `/commodity-curves/${id}`, date: r => str(r.as_of_date) },
  commodity_spot_price: { label: 'Spot price', plural: 'Spot prices', apiPath: '/v1/commodity-spot-prices', href: id => `/commodity-spot-prices/${id}`, date: r => str(r.as_of_date) },
  fx_spot: { label: 'FX spot', plural: 'FX spots', apiPath: '/v1/fx-spots', date: r => str(r.as_of) ?? str(r.as_of_date) },
};

export function marketObjectLabel(kind: string): string {
  return MARKET_OBJECT_KINDS[kind as SnapshotItemKind]?.label ?? kind;
}

export function marketObjectHref(kind: string, id: string): string | undefined {
  return MARKET_OBJECT_KINDS[kind as SnapshotItemKind]?.href?.(id);
}

export async function listMarketObjects(kind: SnapshotItemKind): Promise<MarketObjectRow[]> {
  const info = MARKET_OBJECT_KINDS[kind];
  const out: MarketObjectRow[] = [];
  for (let offset = 0; offset < 10_000; offset += 200) {
    const page = unwrapResult(
      await orchestratorGet<{ items?: Array<Record<string, unknown>>; page?: { has_more?: boolean } }>(`${info.apiPath}?limit=200&offset=${offset}`),
    );
    for (const r of page.items ?? []) {
      const id = str(r.id);
      if (!id) continue;
      out.push({
        kind,
        id,
        name: info.name?.(r) ?? str(r.name) ?? id,
        version: typeof r.version === 'number' ? r.version : null,
        date: info.date?.(r) ?? (r.body && typeof r.body === 'object' ? info.date?.(r.body as Record<string, unknown>) ?? null : null),
        href: info.href?.(id),
      });
    }
    if (!page.page?.has_more) break;
  }
  return out;
}

/** Every kind; a kind that fails to load is reported, not fatal. */
export async function listAllMarketObjects(kinds: SnapshotItemKind[]): Promise<{ rows: MarketObjectRow[]; failed: SnapshotItemKind[] }> {
  const results = await Promise.allSettled(kinds.map(listMarketObjects));
  const rows: MarketObjectRow[] = [];
  const failed: SnapshotItemKind[] = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') rows.push(...r.value);
    else failed.push(kinds[i]);
  });
  return { rows, failed };
}
