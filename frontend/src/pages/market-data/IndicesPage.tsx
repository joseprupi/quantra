import { isTradeOwned, type EntityOwner } from '../../lib/types';
// Indices: the rate and inflation index definitions curves and trades use.
import { useCallback, useEffect, useState } from 'react';
import { EntityListPage, useListLifecycle } from '../../components/entity';
import ImportButton from '../../components/entity/ImportButton';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Notice from '../../components/ui/Notice';
import { StoredIndexSpec, indexStore, indexUuid, refreshIndices, restoreIndex } from '../../lib/storage/indices';
import { datedFileName, downloadJson, slugFileName } from '../../lib/download';
import { businessIdProblem } from '../../lib/ids';
import { formatTimestamp } from '../../lib/time';
import { INDEX_TYPE_LABEL, indexUsers } from './indexAdapter';

function indexSummary(idx: StoredIndexSpec): string {
  if (idx.type === 'IBOR') return `${idx.family ?? ''} ${idx.tenor_number ?? ''}${(idx.tenor_time_unit ?? '')[0] ?? ''} · ${idx.day_counter}`;
  if (idx.type === 'Overnight') return `${idx.overnight_name ?? ''} · ${idx.day_counter}`;
  return `${idx.family_name ?? ''} · ${idx.kind === 'YoYInflation' ? 'year-on-year' : 'zero'} · ${idx.frequency ?? ''}`;
}

async function importIndexFile(file: File): Promise<{ created: number; present: number }> {
  let data: unknown;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error(`${file.name} is not valid JSON.`);
  }
  const items = (Array.isArray(data) ? data : [data]).filter((x): x is StoredIndexSpec => !!x && typeof x === 'object' && typeof (x as StoredIndexSpec).id === 'string');
  if (items.length === 0) throw new Error(`${file.name} has no indices (objects with an "id").`);
  const existing = new Set((await refreshIndices()).map(i => i.id));
  let created = 0;
  let present = 0;
  for (const item of items) {
    if (existing.has(item.id)) {
      present++;
      continue;
    }
    const problem = businessIdProblem(item.id, 'Index ID');
    if (problem) throw new Error(`“${item.id}”: ${problem}`);
    await indexStore.save(item);
    created++;
  }
  return { created, present };
}

export default function IndicesPage() {
  const [rows, setRows] = useState<StoredIndexSpec[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [type, setType] = useState('');
  const [importResult, setImportResult] = useState<{ ok: string | null; error: unknown }>({ ok: null, error: null });

  const reload = useCallback(async () => {
    try {
      await refreshIndices();
      setRows((await indexStore.getAll()).filter(i => !isTradeOwned(i as { id?: string; name?: string; owner?: EntityOwner })));
      setError(null);
    } catch (err) {
      setError(err);
      setRows(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const lc = useListLifecycle<StoredIndexSpec>({
    thing: 'index',
    getId: i => indexUuid(i.id) ?? i.id,
    getName: i => i.id,
    rows,
    remove: i => indexStore.delete(i.id),
    restore: uuid => restoreIndex(uuid),
    export: i => downloadJson(slugFileName(i.id), [i]),
    dependants: indexUsers,
    onChanged: () => void reload(),
  });

  return (
    <>
      <EntityListPage<StoredIndexSpec>
        recentlyDeleted={{ entityPath: '/v1/indices', onRestored: () => void reload() }}
        title="Indices"
        subtitle="Term-rate, overnight and inflation index definitions used by curves and trades."
        items={rows}
        error={error}
        onRetry={() => void reload()}
        getId={i => indexUuid(i.id) ?? i.id}
        getName={i => i.id}
        searchText={i => `${i.id} ${i.description ?? ''} ${indexSummary(i)} ${i.currency ?? ''}`}
        filter={i => !type || i.type === type}
        filters={
          <select value={type} onChange={e => setType(e.target.value)} aria-label="Index type" className="rounded-lg border border-line-strong bg-surface-sunken px-3 py-1.5 text-sm text-fg">
            <option value="">All types</option>
            {Object.entries(INDEX_TYPE_LABEL).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        }
        columns={[
          { key: 'id', header: 'ID', render: i => <span className="font-mono">{i.id}</span>, sortValue: i => i.id },
          { key: 'type', header: 'Type', render: i => INDEX_TYPE_LABEL[i.type] ?? i.type, sortValue: i => i.type },
          { key: 'detail', header: 'Definition', render: i => indexSummary(i) },
          { key: 'calendar', header: 'Calendar', render: i => i.calendar, sortValue: i => i.calendar },
          { key: 'fixings', header: 'Fixings', align: 'right', render: i => String(i.fixings?.length ?? 0), sortValue: i => i.fixings?.length ?? 0 },
          { key: 'description', header: 'Description', render: i => i.description || '—' },
          { key: 'updated', header: 'Updated', className: 'whitespace-nowrap text-xs', render: i => formatTimestamp(i.updatedAt), sortValue: i => i.updatedAt },
        ]}
        rowHref={i => `/indices/${indexUuid(i.id) ?? encodeURIComponent(i.id)}`}
        rowActions={lc.actions}
        newLabel="New index"
        newTo="/indices/new"
        noun={['index', 'indices']}
        emptyDescription="Create the indices your curves and trades refer to, or import a JSON export."
        toolbar={
          <>
            <ImportButton
              testId="index-import"
              onFile={async file => {
                try {
                  const n = await importIndexFile(file);
                  setImportResult({ ok: `Imported ${n.created} index(es); ${n.present} already present.`, error: null });
                  await reload();
                } catch (err) {
                  setImportResult({ ok: null, error: err });
                }
              }}
            />
            <Button onClick={() => downloadJson(datedFileName('indices'), rows ?? [])} disabled={!rows?.length}>
              Export all
            </Button>
          </>
        }
        notices={
          <>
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
