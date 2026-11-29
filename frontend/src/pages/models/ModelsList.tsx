// Models: calibrated Hull-White models for Bermudan swaptions.
import { useCallback, useEffect, useState } from 'react';
import { EntityListPage, useListLifecycle } from '../../components/entity';
import ImportButton from '../../components/entity/ImportButton';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Notice from '../../components/ui/Notice';
import {
  deleteSwaptionModel,
  getSwaptionModels,
  refreshSwaptionModels,
  restoreSwaptionModel,
  saveSwaptionModel,
  swaptionModelUuid,
  type SwaptionModelRecord,
} from '../../lib/storage/swaptionModels';
import { businessIdProblem, idFromName } from '../../lib/ids';
import { datedFileName, downloadJson, slugFileName } from '../../lib/download';
import { formatTimestamp } from '../../lib/time';

const fmt = (v: number | undefined, d = 6) => (typeof v === 'number' ? v.toFixed(d) : '—');

export default function ModelsList() {
  const [rows, setRows] = useState<SwaptionModelRecord[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [importResult, setImportResult] = useState<{ ok: string | null; error: unknown }>({ ok: null, error: null });

  const reload = useCallback(async () => {
    try {
      setRows([...(await refreshSwaptionModels())]);
      setError(null);
    } catch (err) {
      setError(err);
      setRows(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const lc = useListLifecycle<SwaptionModelRecord>({
    thing: 'model',
    getId: m => swaptionModelUuid(m.id) ?? m.id,
    getName: m => m.id,
    rows,
    remove: m => deleteSwaptionModel(m.id),
    restore: uuid => restoreSwaptionModel(uuid),
    duplicate: async (m, name) => {
      const taken = new Set(getSwaptionModels().map(x => x.id));
      let id = idFromName(name.replace(/\s+\(copy( \d+)?\)$/, '_copy'), 'model');
      for (let n = 2; taken.has(id); n += 1) id = `${idFromName(m.id)}_copy${n}`;
      await saveSwaptionModel({ ...m, id });
    },
    export: m => downloadJson(slugFileName(m.id), m),
    onChanged: () => void reload(),
  });

  return (
    <>
      <EntityListPage<SwaptionModelRecord>
        recentlyDeleted={{ entityPath: '/v1/swaption-models', onRestored: () => void reload() }}
        title="Models"
        subtitle="Hull-White models calibrated to swaption volatilities, used to price Bermudan swaptions."
        items={rows}
        error={error}
        onRetry={() => void reload()}
        getId={m => swaptionModelUuid(m.id) ?? m.id}
        getName={m => m.id}
        searchText={m => `${m.id} ${m.vol_surface_id ?? ''} ${m.swap_index_id ?? ''}`}
        columns={[
          { key: 'id', header: 'Model ID', render: m => <span className="font-mono">{m.id}</span>, sortValue: m => m.id },
          { key: 'asof', header: 'As of', className: 'whitespace-nowrap', render: m => m.as_of_date ?? '—', sortValue: m => m.as_of_date ?? '' },
          { key: 'a', header: 'a', align: 'right', render: m => fmt(m.hw_a), sortValue: m => m.hw_a },
          { key: 'sigma', header: 'sigma', align: 'right', render: m => fmt(m.hw_sigma), sortValue: m => m.hw_sigma },
          { key: 'rmse', header: 'RMSE', align: 'right', render: m => fmt(m.rmse), sortValue: m => m.rmse ?? null },
          { key: 'surface', header: 'Vol surface', render: m => m.vol_surface_id ?? '—' },
          { key: 'warn', header: 'Fit', render: m => (m.a_poorly_identified ? <span className="text-warn">a poorly identified</span> : 'ok') },
          { key: 'updated', header: 'Updated', className: 'whitespace-nowrap text-xs', render: m => formatTimestamp(m.updatedAt), sortValue: m => m.updatedAt },
        ]}
        rowHref={m => `/models/swaption/${swaptionModelUuid(m.id) ?? encodeURIComponent(m.id)}`}
        rowActions={lc.actions}
        newLabel="New model"
        newTo="/models/swaption/new"
        noun={['model', 'models']}
        emptyDescription="Calibrate a Hull-White model to a swaption volatility surface to price Bermudan swaptions."
        toolbar={
          <>
            <ImportButton
              testId="model-import"
              onFile={async file => {
                try {
                  let data: unknown;
                  try {
                    data = JSON.parse(await file.text());
                  } catch {
                    throw new Error(`${file.name} is not valid JSON.`);
                  }
                  const items = (Array.isArray(data) ? data : [data]) as SwaptionModelRecord[];
                  const taken = new Set(getSwaptionModels().map(m => m.id));
                  let created = 0;
                  let present = 0;
                  for (const m of items) {
                    if (!m?.id || typeof m.hw_a !== 'number') continue;
                    if (taken.has(m.id)) {
                      present++;
                      continue;
                    }
                    const problem = businessIdProblem(m.id, 'Model ID');
                    if (problem) throw new Error(`“${m.id}”: ${problem}`);
                    await saveSwaptionModel(m);
                    created++;
                  }
                  setImportResult({ ok: `Imported ${created} model(s); ${present} already present.`, error: null });
                  await reload();
                } catch (err) {
                  setImportResult({ ok: null, error: err });
                }
              }}
            />
            <Button onClick={() => downloadJson(datedFileName('swaption-models'), rows ?? [])} disabled={!rows?.length}>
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
