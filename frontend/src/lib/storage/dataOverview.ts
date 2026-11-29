// Counts of what the user saved, read fresh from the server (the page-load
// caches can be stale after an import, a clear or work in another tab).
import * as crud from '../api/crud';
import { listAllOptionSheets } from '../api/optionSheets';
import { unwrapResult } from '../api/apiError';

export interface DataOverviewStats {
  indices: number;
  curves: number;
  curveSets: number;
  volSurfaces: number;
  creditCurves: number;
  swaptionModels: number;
  optionSheets: number;
  fixedBonds: number;
  floatingBonds: number;
  swaps: number;
  inflationSwaps: number;
  swaptions: number;
  cds: number;
  equityOptions: number;
  commodityCurves: number;
  spotPrices: number;
  commoditySwaps: number;
  total: number;
}

const PAGE = 200;

type Row = { id: string; request?: Record<string, unknown> | null };

async function listRows(client: crud.NamedCrudClient<unknown, unknown, unknown, unknown>): Promise<Row[]> {
  const rows: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = unwrapResult(await client.list({ limit: PAGE, offset })) as { items: Row[]; page?: { has_more?: boolean } };
    rows.push(...page.items);
    if (!page.page?.has_more) break;
  }
  return rows;
}

const count = async (client: unknown) => (await listRows(client as never)).length;

/**
 * Trades of a product table: one summary row asked for, the count read from
 * `page.total` (the list hides each trade's pricing rows). A server that does
 * not count is scanned and the listed trade records counted.
 */
const countTrades = async (client: unknown, wrapperRecords = true) => {
  const c = client as crud.NamedCrudClient<unknown, unknown, unknown, unknown>;
  const first = unwrapResult(await c.list({ limit: 1, offset: 0, fields: 'summary' })) as { page?: { total?: unknown } };
  if (typeof first.page?.total === 'number') return first.page.total;
  const rows = await listRows(c);
  return wrapperRecords ? rows.filter(r => r.request && r.request.__wrapper__ === true).length : rows.length;
};

export async function loadDataOverviewStats(): Promise<DataOverviewStats> {
  const [indices, curves, curveSets, volSurfaces, creditCurves, swaptionModels, optionSheets, fixedBonds, floatingBonds, swaps, inflationSwaps, swaptions, cds, equityOptions, commodityCurves, spotPrices, commoditySwaps] =
    await Promise.all([
      count(crud.indices),
      count(crud.curves),
      count(crud.curveSets),
      count(crud.volSurfaces),
      count(crud.creditCurves),
      // Calibrated models (a priced swaption's own model rows are part of the trade).
      listRows(crud.swaptionModels as never).then(rows => rows.filter(r => (r as { kind?: string }).kind === 'HullWhiteLattice' && typeof (r as { payload?: { hw_a?: unknown } }).payload?.hw_a === 'number').length),
      listAllOptionSheets().then(r => unwrapResult(r).length),
      countTrades(crud.bondsFixed),
      countTrades(crud.bondsFloating),
      countTrades(crud.swapsIr),
      countTrades(crud.swapsInflation),
      countTrades(crud.swaptions),
      countTrades(crud.cds),
      countTrades(crud.equityOptions),
      count(crud.commodityCurves),
      count(crud.commoditySpotPrices),
      countTrades(crud.commoditySwaps, false),
    ]);
  const counts = { indices, curves, curveSets, volSurfaces, creditCurves, swaptionModels, optionSheets, fixedBonds, floatingBonds, swaps, inflationSwaps, swaptions, cds, equityOptions, commodityCurves, spotPrices, commoditySwaps };
  return { ...counts, total: Object.values(counts).reduce((a, b) => a + b, 0) };
}
