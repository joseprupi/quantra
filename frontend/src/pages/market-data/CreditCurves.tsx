import { isTradeOwned } from '../../lib/types';
// Credit curves: list of the saved CDS hazard / spread term structures.
import { useCallback, useEffect, useState } from 'react';
import { EntityListPage, useListLifecycle } from '../../components/entity';
import ImportButton from '../../components/entity/ImportButton';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Notice from '../../components/ui/Notice';
import {
  CreditCurveSpec,
  creditCurveUuid,
  deleteCreditCurve,
  getCreditCurves,
  refreshCreditCurves,
  restoreCreditCurve,
  saveCreditCurve,
} from '../../lib/storage/creditCurves';
import { datedFileName, downloadJson, slugFileName } from '../../lib/download';
import { formatTimestamp } from '../../lib/time';
import { idFromName } from '../../lib/ids';
import { creditCurveUsers, importCreditCurveFile, SOURCE_LABEL } from './creditCurveAdapter';

export default function CreditCurves() {
  const [rows, setRows] = useState<CreditCurveSpec[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [importResult, setImportResult] = useState<{ ok: string | null; error: unknown }>({ ok: null, error: null });

  const reload = useCallback(async () => {
    try {
      setRows((await refreshCreditCurves()).filter(c => !isTradeOwned(c)));
      setError(null);
    } catch (err) {
      setError(err);
      setRows(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const lc = useListLifecycle<CreditCurveSpec>({
    thing: 'credit curve',
    getId: c => creditCurveUuid(c.id) ?? c.id,
    getName: c => c.name || c.id,
    rows,
    remove: c => deleteCreditCurve(c.id),
    restore: uuid => restoreCreditCurve(uuid),
    duplicate: async (c, name) => {
      const taken = new Set(getCreditCurves().map(x => x.id));
      let id = idFromName(name, 'credit_curve');
      for (let n = 2; taken.has(id); n += 1) id = `${idFromName(name, 'credit_curve')}_${n}`;
      const { createdAt: _c, updatedAt: _u, ...rest } = c;
      void _c;
      void _u;
      await saveCreditCurve({ ...JSON.parse(JSON.stringify(rest)), id, name });
    },
    export: c => downloadJson(slugFileName(c.name || c.id), [c]),
    dependants: creditCurveUsers,
    onChanged: () => void reload(),
  });

  return (
    <>
      <EntityListPage<CreditCurveSpec>
        recentlyDeleted={{ entityPath: '/v1/credit-curves', onRestored: () => void reload() }}
        title="Credit curves"
        subtitle="Hazard-rate or par-spread term structures used to price CDS."
        items={rows}
        error={error}
        onRetry={() => void reload()}
        getId={c => creditCurveUuid(c.id) ?? c.id}
        getName={c => c.name || c.id}
        searchText={c => `${c.name ?? ''} ${c.id} ${c.reference_entity ?? ''} ${c.currency ?? ''}`}
        columns={[
          { key: 'name', header: 'Name', render: c => c.name || c.id, sortValue: c => c.name || c.id },
          { key: 'id', header: 'ID', render: c => <span className="font-mono text-xs">{c.id}</span>, sortValue: c => c.id },
          { key: 'currency', header: 'Currency', render: c => c.currency ?? '—', sortValue: c => c.currency ?? '' },
          { key: 'source', header: 'Built from', render: c => SOURCE_LABEL[c.source] ?? c.source, sortValue: c => c.source },
          {
            key: 'recovery',
            header: 'Recovery',
            align: 'right',
            render: c => `${(c.recovery_rate * 100).toFixed(1)} %`,
            sortValue: c => c.recovery_rate,
          },
          {
            key: 'detail',
            header: 'Points',
            align: 'right',
            render: c => (c.source === 'flat' ? `flat hazard ${((c.flat_hazard_rate ?? 0) * 100).toFixed(2)} %` : String(c.points?.length ?? 0)),
          },
          { key: 'updated', header: 'Updated', className: 'whitespace-nowrap text-xs', render: c => formatTimestamp(c.updatedAt), sortValue: c => c.updatedAt ?? '' },
        ]}
        rowHref={c => `/credit-curves/${creditCurveUuid(c.id) ?? encodeURIComponent(c.id)}`}
        rowActions={lc.actions}
        newLabel="New credit curve"
        newTo="/credit-curves/new"
        noun={['credit curve', 'credit curves']}
        emptyDescription="Create one to price CDS, or import a JSON export."
        toolbar={
          <>
            <ImportButton
              testId="credit-import"
              onFile={async file => {
                try {
                  const n = await importCreditCurveFile(file);
                  setImportResult({ ok: `Imported ${n.created} credit curve(s); ${n.present} already present.`, error: null });
                  await reload();
                } catch (err) {
                  setImportResult({ ok: null, error: err });
                }
              }}
            />
            <Button onClick={() => downloadJson(datedFileName('credit-curves'), rows ?? [])} disabled={!rows?.length}>
              Export all
            </Button>
          </>
        }
        notices={
          <>
            {lc.notices}
            {importResult.ok ? <Notice onDismiss={() => setImportResult({ ok: null, error: null })}>{importResult.ok}</Notice> : null}
            {importResult.error ? (
              <ErrorBanner error={importResult.error} title="Import failed" onDismiss={() => setImportResult({ ok: null, error: null })} />
            ) : null}
          </>
        }
      />
      {lc.dialog}
    </>
  );
}
