/**
 * The product tables a position can point at: label, API path, where the
 * trade opens in the portal, and how to find trades (server-side search,
 * one page of results; never a whole table).
 *
 * A position's `trade_id` is the id of the trade record row in the product
 * table (the row the product list shows and the History panel reads). Older
 * trades keep their priced row (`appId`) instead; the product page opens
 * either id (it resolves a priced row to its trade).
 */
import type { ProductKind } from '../api/portfolio';
import { listTradePage, searchTrades, type TradeSummary } from '../api/tradeList';
import type { OrchestratorResult } from '../api/types';
import { unwrapResult } from '../api/apiError';

export interface ProductInfo {
  kind: ProductKind;
  label: string;
  /** Plural, for group headers. */
  plural: string;
  apiPath: string;
  /** List route of the product page; undefined when the portal has no page for it. */
  basePath?: string;
  /** The editor route takes the row id (not a portal save's route key). */
  routeById?: boolean;
}

export const PRODUCTS: ProductInfo[] = [
  { kind: 'swaps_ir', label: 'IR swap', plural: 'IR swaps', apiPath: '/v1/swaps/ir', basePath: '/products/ir-swap' },
  { kind: 'swaptions', label: 'Swaption', plural: 'Swaptions', apiPath: '/v1/swaptions', basePath: '/products/swaption' },
  { kind: 'swaps_inflation', label: 'Inflation swap', plural: 'Inflation swaps', apiPath: '/v1/swaps/inflation', basePath: '/products/inflation-swaps' },
  { kind: 'cds', label: 'CDS', plural: 'CDS', apiPath: '/v1/cds', basePath: '/products/cds' },
  { kind: 'equity_options', label: 'Equity option', plural: 'Equity options', apiPath: '/v1/equity-options', basePath: '/products/equity-options' },
  { kind: 'bonds_fixed', label: 'Fixed-rate bond', plural: 'Fixed-rate bonds', apiPath: '/v1/bonds/fixed', basePath: '/products/fixed-rate-bond' },
  { kind: 'bonds_floating', label: 'Floating-rate bond', plural: 'Floating-rate bonds', apiPath: '/v1/bonds/floating', basePath: '/products/floating-rate-bond' },
  { kind: 'commodity_swaps', label: 'Commodity swap', plural: 'Commodity swaps', apiPath: '/v1/commodity-swaps', basePath: '/products/commodity-swaps', routeById: true },
  { kind: 'fx_forwards', label: 'FX forward', plural: 'FX forwards', apiPath: '/v1/fx-forwards', basePath: '/products/fx-forwards', routeById: true },
];

export const PRODUCT_BY_KIND: Record<ProductKind, ProductInfo> = Object.fromEntries(PRODUCTS.map(p => [p.kind, p])) as Record<ProductKind, ProductInfo>;

export function productLabel(kind: string): string {
  return PRODUCT_BY_KIND[kind as ProductKind]?.label ?? kind;
}

/**
 * Where a trade opens: a list row by its route key (or row id for tables
 * routed by id); a bare id (a position's trade id) as is, since the product
 * page resolves a row id too.
 */
export function tradeHref(kind: string, trade: string | { id: string; routeId: string }): string | undefined {
  const info = PRODUCT_BY_KIND[kind as ProductKind];
  if (!info?.basePath) return undefined;
  const key = typeof trade === 'string' ? trade : info.routeById ? trade.id : trade.routeId;
  return `${info.basePath}/${encodeURIComponent(key)}`;
}

export interface FoundTrades {
  items: TradeSummary[];
  /** Matching trades (null when not counted). */
  total: number | null;
  /** More match than shown: refine the search. */
  hasMore: boolean;
  /** Product tables that could not be searched (older servers only). */
  failed: ProductKind[];
}

export interface FindTradesQuery {
  q: string;
  productKind?: ProductKind;
  /** Leave out the trades this book already holds. */
  notInBookId?: string;
  limit?: number;
}

/**
 * Trades matching `q` over every product table (or one): `/v1/trades/search`.
 * A server without that route (404/405) is asked table by table for the
 * first page, filtered here by name.
 */
export async function findTrades(query: FindTradesQuery): Promise<FoundTrades> {
  const limit = query.limit ?? 50;
  const res = await searchTrades({ q: query.q, productKind: query.productKind, notInBookId: query.notInBookId, limit });
  if (res.ok) return { items: res.data.items, total: res.data.total, hasMore: res.data.hasMore, failed: [] };
  if (res.httpStatus !== 404 && res.httpStatus !== 405) unwrapResult(res);
  const kinds = query.productKind ? [query.productKind] : PRODUCTS.map(p => p.kind);
  const needle = query.q.trim().toLowerCase();
  const pages: Array<OrchestratorResult<{ items: TradeSummary[]; hasMore: boolean }> | null> = await Promise.all(
    kinds.map(k => listTradePage(PRODUCT_BY_KIND[k].apiPath, { q: query.q, limit, offset: 0 }, k).catch(() => null)),
  );
  const items: TradeSummary[] = [];
  const failed: ProductKind[] = [];
  let hasMore = false;
  pages.forEach((p, i) => {
    if (!p || !p.ok) {
      failed.push(kinds[i]);
      return;
    }
    hasMore ||= p.data.hasMore;
    items.push(
      ...p.data.items.filter(t => (!needle || `${t.name} ${t.externalId ?? ''}`.toLowerCase().includes(needle)) && !(query.notInBookId && t.bookIds.includes(query.notInBookId))),
    );
  });
  return { items: items.slice(0, limit), total: null, hasMore: hasMore || items.length > limit, failed };
}
