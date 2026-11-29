import { useCallback, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useListLifecycle } from '../entity';
import PagedEntityList, { type PagedListColumn, type PagedResult } from '../entity/PagedEntityList';
import ImportButton from '../entity/ImportButton';
import Button from '../ui/Button';
import ErrorBanner from '../ui/ErrorBanner';
import Notice from '../ui/Notice';
import type { EntityUiConfig } from '../ui/entityUi';
import { formatTimestamp } from '../../lib/time';
import { downloadJson, type WrappedStore } from '../../lib/storage/wrappedStore';
import {
  deleteTrade,
  duplicateTrade,
  exportTrades,
  importTrades,
  restoreDeletedTrade,
  restoreTradeByUuid,
  type DeletedTrade,
} from '../../lib/storage/wrappedStoreTrades';
import { unwrapResult } from '../../lib/api/apiError';
import { listTradePage, type TradeListQuery, type TradeSummary } from '../../lib/api/tradeList';
import type { ProductKind } from '../../lib/api/portfolio';
import type { DeletedTradeState } from './useProductEditor';
import { datedFileName } from '../../lib/download';

interface ProductListPageProps<R> {
  store: WrappedStore<R>;
  ui: EntityUiConfig;
  subtitle: string;
  basePath: string;
  /** API path of the product table, e.g. `/v1/swaps/ir`. */
  entityPath: string;
  /** Position product kind of the table (`swaps_ir`, …). */
  kind: ProductKind;
  pricedIdKey: string;
  /** Used in the export file name and format, e.g. `ir-swaps`. */
  productSlug: string;
  newLabel: string;
}

/** Sentence case inside a sentence; acronyms (CDS, IR, FX) stay as they are. */
function lowerWord(label: string): string {
  return label
    .split(' ')
    .map(w => (w.length > 1 && w === w.toUpperCase() ? w : w.toLowerCase()))
    .join(' ');
}

export function formatNotional(n: number | null): string {
  return n === null ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** The columns every trade list shows (summary fields; sortable where the API sorts). */
export function tradeColumns(): PagedListColumn<TradeSummary>[] {
  return [
    { key: 'name', header: 'Name', render: t => t.name, sortKey: 'name', className: 'min-w-[16rem]' },
    { key: 'ref', header: 'Trade ref', render: t => t.tradeRef ?? t.externalId ?? '—', sortKey: 'trade_ref', className: 'whitespace-nowrap' },
    { key: 'cpty', header: 'Counterparty', render: t => t.counterparty ?? '—' },
    { key: 'summary', header: 'Description', render: t => t.summaryLine ?? '—', className: 'text-fg-secondary' },
    { key: 'currency', header: 'Ccy', render: t => t.currency ?? '—', sortKey: 'currency' },
    { key: 'notional', header: 'Notional', render: t => formatNotional(t.notional), sortKey: 'notional', align: 'right', className: 'whitespace-nowrap' },
    { key: 'start', header: 'Start', render: t => t.start ?? '—', className: 'whitespace-nowrap' },
    { key: 'maturity', header: 'Maturity', render: t => t.maturity ?? '—', sortKey: 'maturity', className: 'whitespace-nowrap' },
    { key: 'books', header: 'Books', render: t => (t.books.length ? t.books.join(', ') : '—') },
    { key: 'updated', header: 'Last saved', render: t => formatTimestamp(t.updatedAt ?? undefined), sortKey: 'updated_at', className: 'whitespace-nowrap' },
  ];
}

/**
 * The list page of every product: one page of trades at a time from the API
 * (search, currency, book, maturity and created filters, sortable columns,
 * total count, all in the URL), row click opens the trade, a row menu
 * (Duplicate, Export JSON, Delete with a Restore notice), Export all with
 * progress, an additive Import and a "Recently deleted" section.
 */
export default function ProductListPage<R>({
  store,
  ui,
  subtitle,
  basePath,
  entityPath,
  kind,
  pricedIdKey,
  productSlug,
  newLabel,
}: ProductListPageProps<R>) {
  const location = useLocation();
  const thing = lowerWord(ui.singular);
  const plural = lowerWord(ui.plural);
  const [rows, setRows] = useState<TradeSummary[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [toolbarError, setToolbarError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  // What a delete removed (owned rows included), keyed by record id, so the
  // Restore notice brings all of it back.
  const deletedTrades = useRef(new Map<string, DeletedTrade>());
  const handedOver = (location.state as DeletedTradeState | null)?.deletedTrade;
  if (handedOver && !deletedTrades.current.has(handedOver.recordId)) {
    deletedTrades.current.set(handedOver.recordId, handedOver);
  }

  const reload = useCallback(() => setReloadKey(k => k + 1), []);

  const load = useCallback(
    async (query: TradeListQuery): Promise<PagedResult<TradeSummary>> => unwrapResult(await listTradePage(entityPath, query, kind)),
    [entityPath, kind],
  );

  const lc = useListLifecycle<TradeSummary>({
    thing,
    getId: t => t.routeId,
    getName: t => t.name,
    rows,
    remove: async t => {
      const gone = await deleteTrade(store, t.routeId);
      if (gone) deletedTrades.current.set(t.routeId, gone);
    },
    restore: async id => {
      const gone = deletedTrades.current.get(id);
      if (!gone) throw new Error('This trade can be restored from “Recently deleted” below.');
      const problem = await restoreDeletedTrade(store, gone);
      if (problem) throw new Error(problem);
      deletedTrades.current.delete(id);
    },
    duplicate: async (t, name) => {
      const res = await duplicateTrade(store, t.routeId, pricedIdKey, name);
      if (!res.ok) throw new Error(res.message);
    },
    export: t => {
      void exportTrades(store, productSlug, [t.routeId]).then(file => downloadJson(`${productSlug}-${slug(t.name)}.json`, file));
    },
    onChanged: reload,
  });

  const exportAll = async () => {
    setToolbarError(null);
    setProgress(`Reading ${plural}…`);
    try {
      const file = await exportTrades(store, productSlug, undefined, p =>
        setProgress(`Exporting ${p.done.toLocaleString('en-US')}${p.total !== null ? ` of ${p.total.toLocaleString('en-US')}` : ''} ${plural}…`),
      );
      downloadJson(datedFileName(productSlug), file);
      setNotice(`Exported ${file.trades.length.toLocaleString('en-US')} ${file.trades.length === 1 ? thing : plural}.`);
    } catch (err) {
      setToolbarError(err);
    } finally {
      setProgress(null);
    }
  };

  const importFile = async (file: File) => {
    setToolbarError(null);
    setNotice(null);
    try {
      const data = JSON.parse(await file.text());
      const res = await importTrades(store, pricedIdKey, data);
      reload();
      if (res.errors.length > 0) {
        setToolbarError(`Imported ${res.imported}; ${res.errors.length} failed: ${res.errors.join('; ')}`);
      } else {
        setNotice(`Imported ${res.imported} ${res.imported === 1 ? thing : plural}.`);
      }
    } catch (err) {
      setToolbarError(err instanceof SyntaxError ? 'The file is not valid JSON.' : err);
    }
  };

  return (
    <>
      <PagedEntityList<TradeSummary>
        title={ui.plural}
        subtitle={subtitle}
        load={load}
        reloadKey={reloadKey}
        onRows={setRows}
        getId={t => t.id}
        getName={t => t.name}
        columns={tradeColumns()}
        rowHref={t => `${basePath}/${encodeURIComponent(t.routeId)}`}
        rowActions={lc.actions}
        filters={['currency', 'book', 'maturity', 'created']}
        defaultSort={{ key: 'updated_at', dir: 'desc' }}
        newLabel={newLabel}
        newTo={`${basePath}/new`}
        noun={[thing, plural]}
        emptyDescription={ui.emptyDescription}
        testId="product-list"
        width="full"
        toolbar={
          <>
            <ImportButton onFile={importFile} testId="product-import" />
            <Button onClick={() => void exportAll()} disabled={progress !== null || rows?.length === 0} data-testid="product-export-all">
              Export all
            </Button>
          </>
        }
        notices={
          <>
            {progress ? (
              <p className="mb-3 text-xs text-fg-muted" role="status" data-testid="product-progress">
                {progress}
              </p>
            ) : null}
            {toolbarError ? <ErrorBanner error={toolbarError} thing={thing} onDismiss={() => setToolbarError(null)} /> : null}
            {notice ? <Notice onDismiss={() => setNotice(null)}>{notice}</Notice> : null}
            {lc.notices}
          </>
        }
        recentlyDeleted={{
          entityPath,
          include: row => (row.request as { __wrapper__?: unknown } | null)?.__wrapper__ === true,
          label: row => {
            const name = (row.request as { name?: unknown } | null)?.name;
            return typeof name === 'string' && name ? name : row.name;
          },
          restore: async row => {
            const problem = await restoreTradeByUuid(store, row.id);
            if (problem) throw new Error(problem);
          },
          onRestored: reload,
        }}
      />
      {lc.dialog}
    </>
  );
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'trade';
}
