// The trades of a sensitivity run: one row per trade (and currency) with its
// delta summed over the scenarios, paged and sorted by the API (largest
// delta in size first by default). A row opens a drawer with the trade's
// ladder per pillar (per curve on a parallel run).
import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import PagedEntityList, { type PagedListColumn, type PagedResult } from '../../../../components/entity/PagedEntityList';
import type { EntityRowAction } from '../../../../components/entity/EntityListPage';
import ErrorBanner from '../../../../components/ui/ErrorBanner';
import Modal from '../../../../components/ui/Modal';
import { unwrapResult } from '../../../../lib/api/apiError';
import { laddersByCurve, listSensitivities, pillarLabel, SENSITIVITY_SORT_KEYS, type SensitivityMode, type SensitivityRow } from '../../../../lib/api/sensitivities';
import type { TradeListQuery } from '../../../../lib/api/tradeList';
import { productLabel, tradeHref } from '../../../../lib/portfolio/products';
import { Delta, DeltaBars, LadderChart, useAllSensitivityRows } from './sensitivityUi';

export function tradeRowId(r: SensitivityRow): string {
  return `${r.trade_id ?? r.trade_name ?? ''}|${r.currency ?? ''}`;
}

function rowHref(r: SensitivityRow): string | undefined {
  return r.product_kind && r.trade_id ? tradeHref(r.product_kind, r.trade_id) : undefined;
}

/**
 * The trade's own deltas: per pillar of each curve (`group_by=pillar&trade_id=…`),
 * or per curve on a parallel run (`group_by=curve&trade_id=…`), in the
 * trade's currency.
 */
export function SensitivityTradeDrawer({
  runId,
  row,
  mode,
  onClose,
  bumpBp,
}: {
  runId: string;
  row: SensitivityRow;
  mode: SensitivityMode | null;
  onClose: () => void;
  bumpBp: number | null;
}) {
  const isParallel = mode === 'parallel';
  const { rows, error, truncated } = useAllSensitivityRows(runId, { groupBy: isParallel ? 'curve' : 'pillar', tradeId: row.trade_id ?? undefined }, row.trade_id, !!row.trade_id);
  // The trade's own rows in the row's currency (a trade has one; the filter keeps that true).
  const own = useMemo(() => (rows ?? []).filter(r => (r.currency ?? null) === (row.currency ?? null)), [rows, row.currency]);
  const ladders = useMemo(() => (isParallel ? [] : laddersByCurve(own)), [own, isParallel]);
  const href = rowHref(row);
  const unit = row.currency ?? 'trade ccy';
  return (
    <Modal title={row.trade_name ?? `Trade ${(row.trade_id ?? '').slice(0, 8)}`} onClose={onClose} variant="drawer" width="sm:max-w-2xl" testId="sensitivity-trade-drawer">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
          <span>
            {productLabel(row.product_kind ?? '')}
            {row.book_name ? ` · ${row.book_name}` : ''}
          </span>
          {href ? (
            <Link to={href} className="ml-auto text-accent hover:underline" data-testid="sensitivity-drawer-open-trade">
              Open trade
            </Link>
          ) : null}
        </div>
        <div className="rounded-lg bg-surface-sunken p-3">
          <p className="text-xs text-fg-muted">Total delta{bumpBp != null ? ` (bump ${bumpBp} bp)` : ''}</p>
          <p className="mt-0.5 text-sm font-semibold">
            <Delta value={row.delta} currency={row.currency} testId="sensitivity-drawer-total" />
          </p>
          <p className="mt-1 text-[11px] text-fg-muted">Sum over every bumped quote that moves this trade.</p>
        </div>
        <section aria-label={isParallel ? 'Delta by curve' : 'Delta by pillar'}>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-fg-muted">{isParallel ? 'By curve' : 'By pillar'}</h3>
          {error ? <ErrorBanner error={error} title="Could not read the trade's deltas" /> : null}
          {!rows && !error ? (
            <p className="text-xs text-fg-muted" role="status">
              Reading the trade's deltas…
            </p>
          ) : null}
          {rows && !own.length ? <p className="text-xs text-fg-muted">No bumped quote moves this trade.</p> : null}
          {rows && own.length && isParallel ? (
            <div data-testid="sensitivity-drawer-curves">
              <DeltaBars items={own.map(r => ({ label: r.curve_name ?? (r.curve_id ?? '').slice(0, 8), delta: r.delta }))} chartKey={`${row.trade_id}`} unit={unit} testId="sensitivity-drawer-chart" />
            </div>
          ) : null}
          {rows && own.length && !isParallel ? (
            <div className="space-y-4" data-testid="sensitivity-drawer-ladders">
              {ladders.map(l => (
                <div key={l.key} data-testid="sensitivity-drawer-ladder" data-curve-name={l.curveName}>
                  <div className="mb-1 flex items-baseline gap-2 text-xs">
                    <span className="font-medium text-fg">{l.curveName}</span>
                    <span className="text-fg-muted">
                      {l.rows.length} {l.rows.length === 1 ? 'pillar' : 'pillars'}
                    </span>
                    <span className="ml-auto text-fg-muted">
                      sum <Delta value={l.sum} />
                    </span>
                  </div>
                  <LadderChart rows={l.rows} curveKey={`${row.trade_id}|${l.key}`} unit={unit} height={200} />
                  <table className="mt-1 w-full text-xs">
                    <tbody>
                      {l.rows.map((r, i) => (
                        <tr key={`${r.quote_index ?? i}`} className="border-b border-line-subtle last:border-0" data-testid="sensitivity-drawer-pillar">
                          <td className="py-1 text-fg">{pillarLabel(r)}</td>
                          <td className="max-w-[12rem] truncate py-1 text-fg-muted" title={r.quote_label ?? undefined}>
                            {r.quote_label ?? '—'}
                          </td>
                          <td className="py-1 text-right">
                            <Delta value={r.delta} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          ) : null}
          {truncated ? <p className="mt-1 text-[11px] text-warn">More rows than the drawer reads; the CSV export holds every row.</p> : null}
          <p className="mt-2 text-[11px] text-fg-muted">The book's sensitivity by curve and maturity is on its own tab; the CSV export holds each trade's sensitivity per bumped quote.</p>
        </section>
      </div>
    </Modal>
  );
}

export default function SensitivityTradesTab({
  runId,
  reloadKey,
  bumpBp,
  mode,
}: {
  runId: string;
  reloadKey: unknown;
  bumpBp: number | null;
  mode: SensitivityMode | null;
}) {
  const [open, setOpen] = useState<SensitivityRow | null>(null);

  const load = useCallback(
    async (query: TradeListQuery): Promise<PagedResult<SensitivityRow>> => {
      const sort = query.sort ? `${query.sort.dir === 'desc' ? '-' : ''}${query.sort.key}` : '-abs_delta';
      const page = unwrapResult(await listSensitivities(runId, { groupBy: 'trade', q: query.q, sort, limit: query.limit, offset: query.offset }));
      return {
        items: page.items ?? [],
        hasMore: !!page.page?.has_more,
        total: page.page?.total ?? null,
        totalIsLowerBound: page.page?.total_exact === false,
        filtersSupported: true,
      };
    },
    [runId],
  );

  const columns: PagedListColumn<SensitivityRow>[] = [
    {
      key: 'trade',
      header: 'Trade',
      sortKey: 'name',
      render: r => <span data-testid="sensitivity-trade">{r.trade_name || <span className="text-fg-muted">{`Trade ${(r.trade_id ?? '').slice(0, 8)}`}</span>}</span>,
      className: 'min-w-[14rem]',
    },
    { key: 'product', header: 'Product', render: r => productLabel(r.product_kind ?? '') || '—', className: 'whitespace-nowrap' },
    { key: 'book', header: 'Book', render: r => r.book_name ?? '—', className: 'whitespace-nowrap' },
    { key: 'currency', header: 'Ccy', sortKey: 'currency', render: r => r.currency ?? '—' },
    {
      key: 'delta',
      header: bumpBp != null ? `Delta (${bumpBp} bp)` : 'Delta',
      sortKey: 'delta',
      align: 'right',
      render: r => <Delta value={r.delta} testId="sensitivity-trade-delta" />,
    },
    {
      key: 'abs',
      header: 'Size',
      sortKey: 'abs_delta',
      align: 'right',
      render: r => <span className="font-mono text-xs text-fg-muted">{Math.abs(r.delta).toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>,
    },
  ];

  const rowActions: EntityRowAction<SensitivityRow>[] = [{ label: 'Show deltas', testId: 'sensitivity-row-show', onSelect: r => setOpen(r) }];

  return (
    <>
      <PagedEntityList<SensitivityRow>
        title="Trades"
        embedded
        load={load}
        reloadKey={reloadKey}
        getId={tradeRowId}
        getName={r => r.trade_name ?? r.trade_id ?? ''}
        columns={columns}
        rowHref={() => undefined}
        onRowOpen={r => setOpen(r)}
        rowActions={rowActions}
        sortKeys={SENSITIVITY_SORT_KEYS}
        searchPlaceholder="Search trades (name)  /"
        noun={['trade', 'trades']}
        emptyTitle="No deltas yet"
        emptyDescription="Each trade's sensitivity appears when its bumped quotes are valued."
        testId="sensitivity-trades"
      />
      {open ? <SensitivityTradeDrawer runId={runId} row={open} mode={mode} onClose={() => setOpen(null)} bumpBp={bumpBp} /> : null}
    </>
  );
}
