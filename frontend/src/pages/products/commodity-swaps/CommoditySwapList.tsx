// Commodity swaps: the saved trades (one stored row per trade), one page at a
// time from the API like every product list.
import { useCallback, useState } from 'react';
import { useListLifecycle } from '../../../components/entity';
import PagedEntityList, { type PagedResult } from '../../../components/entity/PagedEntityList';
import { tradeColumns } from '../../../components/products/ProductListPage';
import { listTradePage, type TradeListQuery, type TradeSummary } from '../../../lib/api/tradeList';
import ImportButton from '../../../components/entity/ImportButton';
import Button from '../../../components/ui/Button';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import Notice from '../../../components/ui/Notice';
import * as crud from '../../../lib/api/crud';
import { unwrapResult } from '../../../lib/api/apiError';
import { COMMODITY_SWAPS_PATH, type CommoditySwapLeg, type CommoditySwapResponse } from '../../../lib/api/commodities';
import { datedFileName, downloadJson, slugFileName } from '../../../lib/download';
import { stripServerKeys } from '../../market-data/commodities/importFile';

const KIND: Record<string, string> = { CommodityFixedPrice: 'Fixed', FuturesFloatingPrice: 'Futures', SpotFloatingPrice: 'Spot' };

export function legSummary(leg: CommoditySwapLeg): string {
  const price = leg.price as Record<string, unknown>;
  const kind = KIND[leg.price_type] ?? leg.price_type;
  if (leg.price_type === 'CommodityFixedPrice') {
    const p = typeof price.price === 'number' ? price.price : Array.isArray(price.prices) ? `${(price.prices as unknown[]).length} prices` : '—';
    return `${leg.pay_receive} fixed ${p}`;
  }
  const spread = typeof price.spread === 'number' && price.spread !== 0 ? ` ${price.spread > 0 ? '+' : ''}${price.spread}` : '';
  return `${leg.pay_receive} ${kind.toLowerCase()}${spread}`;
}

const bodyOf = (s: CommoditySwapResponse) => ({ name: s.name, leg1: s.leg1, leg2: s.leg2 });

async function fullSwap(id: string): Promise<CommoditySwapResponse> {
  return unwrapResult(await crud.commoditySwaps.get(id)) as CommoditySwapResponse;
}

const BULK = 200;

/** Every commodity swap, page by page (Export all only). */
async function allSwaps(onProgress: (done: number, total: number | null) => void): Promise<CommoditySwapResponse[]> {
  const out: CommoditySwapResponse[] = [];
  for (let offset = 0; ; offset += BULK) {
    const page = unwrapResult(await crud.commoditySwaps.list({ limit: BULK, offset })) as {
      items?: CommoditySwapResponse[];
      page?: { has_more?: boolean; total?: number };
    };
    out.push(...(page.items ?? []));
    onProgress(out.length, typeof page.page?.total === 'number' ? page.page.total : null);
    if (!page.page?.has_more) break;
  }
  return out;
}

export default function CommoditySwapList() {
  const [rows, setRows] = useState<TradeSummary[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [progress, setProgress] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{ ok: string | null; error: unknown }>({ ok: null, error: null });
  const reload = useCallback(() => setReloadKey(k => k + 1), []);
  const load = useCallback(
    async (query: TradeListQuery): Promise<PagedResult<TradeSummary>> => unwrapResult(await listTradePage(COMMODITY_SWAPS_PATH, query, 'commodity_swaps')),
    [],
  );

  const lc = useListLifecycle<TradeSummary>({
    thing: 'commodity swap',
    getId: s => s.id,
    getName: s => s.name,
    rows,
    remove: async s => {
      unwrapResult(await crud.commoditySwaps.delete(s.id));
    },
    restore: async id => {
      unwrapResult(await crud.commoditySwaps.restore(id));
    },
    duplicate: async (s, name) => {
      unwrapResult(await crud.commoditySwaps.create({ ...bodyOf(await fullSwap(s.id)), name }));
    },
    export: s => {
      void fullSwap(s.id).then(full => downloadJson(slugFileName(full.name), [bodyOf(full)]));
    },
    onChanged: reload,
  });

  const exportAll = async () => {
    setProgress('Reading commodity swaps…');
    try {
      const all = await allSwaps((done, total) => setProgress(`Read ${done}${total !== null ? ` of ${total}` : ''} commodity swaps…`));
      downloadJson(datedFileName('commodity-swaps'), all.map(bodyOf));
    } catch (err) {
      setImportResult({ ok: null, error: err });
    } finally {
      setProgress(null);
    }
  };

  const importFile = async (file: File) => {
    try {
      let data: unknown;
      try {
        data = JSON.parse(await file.text());
      } catch {
        throw new Error(`${file.name} is not valid JSON.`);
      }
      const items = (Array.isArray(data) ? data : [data]).filter(
        (x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string',
      );
      if (items.length === 0) throw new Error(`${file.name} has no commodity swaps (objects with a "name").`);
      let created = 0;
      let present = 0;
      for (const item of items) {
        // A name that exists already is kept as it is (the API refuses a second one).
        const res = await crud.commoditySwaps.create(stripServerKeys(item) as never);
        if (res.ok) created += 1;
        else if (res.httpStatus === 409) present += 1;
        else unwrapResult(res);
      }
      setImportResult({ ok: `Imported ${created} commodity swap(s); ${present} already present.`, error: null });
      reload();
    } catch (err) {
      setImportResult({ ok: null, error: err });
    }
  };

  return (
    <>
      <PagedEntityList<TradeSummary>
        recentlyDeleted={{ entityPath: COMMODITY_SWAPS_PATH, onRestored: reload }}
        title="Commodity swaps"
        subtitle="Fixed, futures-average and spot-average commodity swaps"
        load={load}
        reloadKey={reloadKey}
        onRows={setRows}
        getId={s => s.id}
        getName={s => s.name}
        testId="product-list"
        width="full"
        columns={tradeColumns()}
        filters={['currency', 'book', 'maturity', 'created']}
        defaultSort={{ key: 'updated_at', dir: 'desc' }}
        rowHref={s => `/products/commodity-swaps/${s.id}`}
        rowActions={lc.actions}
        newLabel="New commodity swap"
        newTo="/products/commodity-swaps/new"
        noun={['commodity swap', 'commodity swaps']}
        emptyDescription="Create one, or import a JSON export."
        toolbar={
          <>
            <ImportButton testId="product-import" onFile={importFile} />
            <Button onClick={() => void exportAll()} disabled={progress !== null || rows?.length === 0}>
              Export all
            </Button>
          </>
        }
        notices={
          <>
            {progress ? (
              <p className="mb-3 text-xs text-fg-muted" role="status">
                {progress}
              </p>
            ) : null}
            {lc.notices}
            {importResult.ok ? <Notice onDismiss={() => setImportResult({ ok: null, error: null })}>{importResult.ok}</Notice> : null}
            {importResult.error ? <ErrorBanner error={importResult.error} title="Import failed" onDismiss={() => setImportResult({ ok: null, error: null })} /> : null}
          </>
        }
      />
      {lc.dialog}
    </>
  );
}
