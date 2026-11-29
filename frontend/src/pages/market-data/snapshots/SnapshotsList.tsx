// Market data → Snapshots: named, frozen sets of market objects (pinned
// versions) and the quote values resolved for them at one as-of date. Built by
// hand ("New snapshot") or every business day after the ingests (end of day).
import { useCallback, useEffect, useState } from 'react';
import { EntityListPage, useListLifecycle } from '../../../components/entity';
import { SnapshotStatusChip, snapshotSourceLabel } from '../../../components/portfolio/SnapshotChips';
import { unwrapResult } from '../../../lib/api/apiError';
import { MARKET_SNAPSHOTS_PATH, itemCount, marketSnapshots, quoteCount, type MarketSnapshotResponse } from '../../../lib/api/portfolio';
import { formatTimestamp } from '../../../lib/time';

export async function listAllSnapshots(): Promise<MarketSnapshotResponse[]> {
  const out: MarketSnapshotResponse[] = [];
  for (let offset = 0; offset < 10_000; offset += 200) {
    const page = unwrapResult(await marketSnapshots.list({ limit: 200, offset }));
    out.push(...(page.items ?? []));
    if (!page.page?.has_more) break;
  }
  return out;
}

const count = (n: number | null) => (n === null ? '—' : n.toLocaleString());

export default function SnapshotsList() {
  const [rows, setRows] = useState<MarketSnapshotResponse[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(async () => {
    try {
      setRows(await listAllSnapshots());
      setError(null);
    } catch (err) {
      setError(err);
      setRows(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const lc = useListLifecycle<MarketSnapshotResponse>({
    thing: 'snapshot',
    getId: s => s.id,
    getName: s => s.name,
    rows,
    remove: async s => {
      unwrapResult(await marketSnapshots.delete(s.id));
    },
    restore: async id => {
      unwrapResult(await marketSnapshots.restore(id));
    },
    onChanged: () => void reload(),
  });

  return (
    <>
      <EntityListPage<MarketSnapshotResponse>
        title="Snapshots"
        subtitle="Frozen market inputs for one as-of date: the curves, surfaces and spots at pinned versions, and the quote values they read. Pricing with a snapshot gives the same number every time."
        items={rows}
        error={error}
        onRetry={() => void reload()}
        getId={s => s.id}
        getName={s => s.name}
        searchText={s => `${s.name} ${s.as_of} ${s.source} ${s.note ?? ''}`}
        defaultSort={{ key: 'asof', dir: 'desc' }}
        columns={[
          { key: 'name', header: 'Name', render: s => s.name, sortValue: s => s.name },
          { key: 'asof', header: 'As of', className: 'whitespace-nowrap', render: s => s.as_of, sortValue: s => s.as_of },
          { key: 'status', header: 'Status', render: s => <SnapshotStatusChip status={s.status} />, sortValue: s => s.status },
          { key: 'source', header: 'Source', render: s => snapshotSourceLabel(s.source), sortValue: s => s.source },
          { key: 'items', header: 'Items', align: 'right', render: s => count(itemCount(s)), sortValue: s => itemCount(s) },
          { key: 'quotes', header: 'Quotes', align: 'right', render: s => count(quoteCount(s)), sortValue: s => quoteCount(s) },
          { key: 'created', header: 'Created', className: 'whitespace-nowrap text-xs', render: s => formatTimestamp(s.frozen_at ?? s.created_at), sortValue: s => s.frozen_at ?? s.created_at },
        ]}
        rowHref={s => `/market-data/snapshots/${s.id}`}
        rowActions={lc.actions}
        newLabel="New snapshot"
        newTo="/market-data/snapshots/new"
        noun={['snapshot', 'snapshots']}
        emptyDescription="Freeze today's market objects, or wait for the end-of-day snapshot after the ingests."
        notices={lc.notices}
        recentlyDeleted={{ entityPath: MARKET_SNAPSHOTS_PATH, onRestored: () => void reload() }}
        testId="snapshots-list"
      />
      {lc.dialog}
    </>
  );
}
