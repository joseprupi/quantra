// "Clear all": delete every entity the user owns on the server.
//
// Lists each entity type afresh from the server (not from the caches loaded
// when the page opened), so rows created in another tab, through the API or
// by the nightly jobs are deleted too. Deletes are soft: each entity can be
// restored through the API. Market-data series are shared data and are not
// touched.
import * as crud from '../api/crud';
import { deleteOptionSheet, listAllOptionSheets } from '../api/optionSheets';
import { toApiError, unwrapResult } from '../api/apiError';
import { refreshCurves } from './curves';
import { refreshCurveSets } from './curveSets';
import { refreshIndices } from './indices';
import { refreshCreditCurves } from './creditCurves';
import { refreshVolSurfaces } from './volSurfaces';
import { refreshSwaptionModels } from './swaptionModels';

const PAGE = 200;

/** Deletion order: what references others goes first. */
const ORDER: Array<{ label: string; client: crud.NamedCrudClient<unknown, unknown, { id: string }, unknown> }> = [
  // Commodity swaps refer to commodity curves, spot prices and rate curves.
  { label: 'commodity swaps', client: crud.commoditySwaps as never },
  { label: 'commodity curves', client: crud.commodityCurves as never },
  { label: 'spot prices', client: crud.commoditySpotPrices as never },
  { label: 'swaps', client: crud.swapsIr as never },
  { label: 'inflation swaps', client: crud.swapsInflation as never },
  { label: 'swaptions', client: crud.swaptions as never },
  { label: 'fixed-rate bonds', client: crud.bondsFixed as never },
  { label: 'floating-rate bonds', client: crud.bondsFloating as never },
  { label: 'CDS', client: crud.cds as never },
  { label: 'equity options', client: crud.equityOptions as never },
  { label: 'curve sets', client: crud.curveSets as never },
  { label: 'swaption models', client: crud.swaptionModels as never },
  { label: 'vol surfaces', client: crud.volSurfaces as never },
  { label: 'curves', client: crud.curves as never },
  { label: 'credit curves', client: crud.creditCurves as never },
  { label: 'indices', client: crud.indices as never },
];

export interface ClearAllReport {
  deleted: Record<string, number>;
  problems: string[];
}

const TRADE_TABLES = new Set(['swaps', 'inflation swaps', 'swaptions', 'fixed-rate bonds', 'floating-rate bonds', 'CDS', 'equity options']);

/** Ids to delete; for trade tables the listed trades come first (deleting one also deletes its pricing rows). */
async function listIds(client: (typeof ORDER)[number]['client'], label: string): Promise<{ ids: string[]; counted: Set<string> }> {
  const rows: Array<{ id: string; request?: Record<string, unknown> | null }> = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = unwrapResult(await client.list({ limit: PAGE, offset })) as {
      items: Array<{ id: string; request?: Record<string, unknown> | null }>;
      page?: { has_more?: boolean };
    };
    rows.push(...page.items);
    if (!page.page?.has_more) break;
  }
  if (!TRADE_TABLES.has(label)) return { ids: rows.map(r => r.id), counted: new Set(rows.map(r => r.id)) };
  const trades = rows.filter(r => r.request?.__wrapper__ === true);
  const others = rows.filter(r => r.request?.__wrapper__ !== true);
  return { ids: [...trades, ...others].map(r => r.id), counted: new Set(trades.map(r => r.id)) };
}

/** Progress of a clear: what is being deleted, how many of how many. */
export type ClearProgress = (p: { label: string; done: number; total: number }) => void;

/** Deletes in flight at once (a large book is tens of thousands of rows). */
const CONCURRENCY = 6;

export async function clearAllServerEntities(onProgress?: ClearProgress): Promise<ClearAllReport> {
  const report: ClearAllReport = { deleted: {}, problems: [] };
  const run = async (
    label: string,
    ids: string[],
    remove: (id: string) => Promise<{ ok: boolean; httpStatus?: number; envelope?: { error: string } }>,
    counted?: Set<string>,
  ) => {
    let n = 0;
    let done = 0;
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        const res = await remove(id);
        // 404: already gone (a trade's pricing rows are deleted with the trade).
        if (res.ok || res.httpStatus === 404) {
          if (!counted || counted.has(id)) n++;
        } else report.problems.push(`${label}: ${res.envelope?.error ?? 'delete failed'}`);
        done += 1;
        if (done % 25 === 0 || done === ids.length) onProgress?.({ label, done, total: ids.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
    report.deleted[label] = n;
  };

  for (const { label, client } of ORDER) {
    if (label === 'curves') {
      // Option sheets reference curves: delete them first.
      try {
        const sheets = unwrapResult(await listAllOptionSheets());
        await run('option sheets', sheets.map(s => s.id), id => deleteOptionSheet(id) as never);
      } catch (err) {
        report.problems.push(`option sheets: ${toApiError(err).message}`);
      }
    }
    try {
      const { ids, counted } = await listIds(client, label);
      await run(label, ids, id => client.delete(id) as never, counted);
    } catch (err) {
      report.problems.push(`${label}: ${toApiError(err).message}`);
    }
  }

  await Promise.allSettled([
    refreshCurves(),
    refreshCurveSets(),
    refreshIndices(),
    refreshCreditCurves(),
    refreshVolSurfaces(),
    refreshSwaptionModels(),
  ]);
  return report;
}
