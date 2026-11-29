// FX forwards: the saved trades (one stored row per trade), one page at a
// time from the API like every product list (search, filters, sort, total).
import { useCallback, useState } from 'react';
import { useListLifecycle } from '../../../components/entity';
import PagedEntityList, { type PagedResult } from '../../../components/entity/PagedEntityList';
import { tradeColumns } from '../../../components/products/ProductListPage';
import Button from '../../../components/ui/Button';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import { unwrapResult } from '../../../lib/api/apiError';
import { FX_FORWARDS_PATH, fxForwards } from '../../../lib/api/fxForwards';
import { listTradePage, type TradeListQuery, type TradeSummary } from '../../../lib/api/tradeList';
import type { components } from '../../../lib/api/_generated/orchestrator';
import { datedFileName, downloadJson, slugFileName } from '../../../lib/download';

type Row = components['schemas']['ProductResponse'];

const BULK = 200;

async function fullRow(id: string): Promise<Row> {
  return unwrapResult(await fxForwards.get(id));
}

/** Every FX forward, page by page (Export all only). */
async function allRows(onProgress: (done: number, total: number | null) => void): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; ; offset += BULK) {
    const page = unwrapResult(await fxForwards.list({ limit: BULK, offset })) as { items?: Row[]; page?: { has_more?: boolean; total?: number } };
    out.push(...(page.items ?? []));
    onProgress(out.length, typeof page.page?.total === 'number' ? page.page.total : null);
    if (!page.page?.has_more) break;
  }
  return out;
}

export default function FxForwardList() {
  const [rows, setRows] = useState<TradeSummary[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [progress, setProgress] = useState<string | null>(null);
  const [toolbarError, setToolbarError] = useState<unknown>(null);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);
  const load = useCallback(
    async (query: TradeListQuery): Promise<PagedResult<TradeSummary>> => unwrapResult(await listTradePage(FX_FORWARDS_PATH, query, 'fx_forwards')),
    [],
  );

  const lc = useListLifecycle<TradeSummary>({
    thing: 'FX forward',
    getId: r => r.id,
    getName: r => r.name,
    rows,
    remove: async r => {
      unwrapResult(await fxForwards.delete(r.id));
    },
    restore: async id => {
      unwrapResult(await fxForwards.restore(id));
    },
    duplicate: async (r, name) => {
      const full = await fullRow(r.id);
      unwrapResult(await fxForwards.create({ name, request: full.request }));
    },
    export: r => {
      void fullRow(r.id).then(full => downloadJson(slugFileName(full.name), [{ name: full.name, request: full.request }]));
    },
    onChanged: reload,
  });

  const exportAll = async () => {
    setToolbarError(null);
    setProgress('Reading FX forwards…');
    try {
      const all = await allRows((done, total) => setProgress(`Read ${done}${total !== null ? ` of ${total}` : ''} FX forwards…`));
      downloadJson(datedFileName('fx-forwards'), all.map(r => ({ name: r.name, request: r.request })));
    } catch (err) {
      setToolbarError(err);
    } finally {
      setProgress(null);
    }
  };

  return (
    <>
      <PagedEntityList<TradeSummary>
        recentlyDeleted={{ entityPath: FX_FORWARDS_PATH, onRestored: reload }}
        title="FX forwards"
        subtitle="Outright FX forwards"
        load={load}
        reloadKey={reloadKey}
        onRows={setRows}
        getId={r => r.id}
        getName={r => r.name}
        testId="product-list"
        width="full"
        columns={tradeColumns()}
        filters={['currency', 'book', 'maturity', 'created']}
        defaultSort={{ key: 'updated_at', dir: 'desc' }}
        rowHref={r => `/products/fx-forwards/${encodeURIComponent(r.id)}`}
        rowActions={lc.actions}
        newLabel="New FX forward"
        newTo="/products/fx-forwards/new"
        noun={['FX forward', 'FX forwards']}
        emptyDescription="Create one to price an outright FX forward."
        toolbar={
          <Button onClick={() => void exportAll()} disabled={progress !== null || rows?.length === 0}>
            Export all
          </Button>
        }
        notices={
          <>
            {progress ? (
              <p className="mb-3 text-xs text-fg-muted" role="status">
                {progress}
              </p>
            ) : null}
            {toolbarError ? <ErrorBanner error={toolbarError} title="Export failed" onDismiss={() => setToolbarError(null)} /> : null}
            {lc.notices}
          </>
        }
      />
      {lc.dialog}
    </>
  );
}
