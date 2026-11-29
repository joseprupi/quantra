// Commodity curves: the saved futures contracts with their quotes.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { EntityListPage, useListLifecycle } from '../../../components/entity';
import ImportButton from '../../../components/entity/ImportButton';
import Button from '../../../components/ui/Button';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import Notice from '../../../components/ui/Notice';
import * as crud from '../../../lib/api/crud';
import { unwrapResult } from '../../../lib/api/apiError';
import { COMMODITY_CURVES_PATH, basisLabel, type CommodityCurveResponse } from '../../../lib/api/commodities';
import { datedFileName, downloadJson, slugFileName } from '../../../lib/download';
import { formatTimestamp } from '../../../lib/time';
import { dependentNames, listAll } from './adapters';
import { curveBodyFromForm, curveFormFromApi } from './curveForm';
import { importEntityFile } from './importFile';

const bodyOf = (c: CommodityCurveResponse) => curveBodyFromForm(curveFormFromApi(c));

export default function CommodityCurvesList() {
  const [rows, setRows] = useState<CommodityCurveResponse[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [importResult, setImportResult] = useState<{ ok: string | null; error: unknown }>({ ok: null, error: null });

  const reload = useCallback(async () => {
    try {
      setRows(await listAll<CommodityCurveResponse>(crud.commodityCurves as never));
      setError(null);
    } catch (err) {
      setError(err);
      setRows(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const lc = useListLifecycle<CommodityCurveResponse>({
    thing: 'commodity curve',
    getId: c => c.id,
    getName: c => c.name,
    rows,
    remove: async c => {
      unwrapResult(await crud.commodityCurves.delete(c.id));
    },
    restore: async id => {
      unwrapResult(await crud.commodityCurves.restore(id));
    },
    duplicate: async (c, name) => {
      unwrapResult(await crud.commodityCurves.create({ ...bodyOf(c), name }));
    },
    export: c => downloadJson(slugFileName(c.name), [bodyOf(c)]),
    dependants: c => dependentNames(COMMODITY_CURVES_PATH, c.id),
    onChanged: () => void reload(),
  });

  const byId = useMemo(() => new Map((rows ?? []).map(c => [c.id, c])), [rows]);
  const quoted = (c: CommodityCurveResponse) => c.contract.months.filter(m => typeof m.price === 'number' || !!m.quote_id).length;
  const linked = (c: CommodityCurveResponse) => c.contract.months.filter(m => !!m.quote_id).length + c.average_quotes.filter(q => !!q.quote_id).length;

  return (
    <>
      <EntityListPage<CommodityCurveResponse>
        recentlyDeleted={{ entityPath: COMMODITY_CURVES_PATH, onRestored: () => void reload() }}
        title="Commodity curves"
        subtitle="Futures contracts and today's quotes; the month prices are built from them."
        items={rows}
        error={error}
        onRetry={() => void reload()}
        getId={c => c.id}
        getName={c => c.name}
        searchText={c => `${c.name} ${c.contract.id} ${c.currency} ${c.unit ?? ''} ${basisLabel(c, byId) ?? ''}`}
        columns={[
          { key: 'name', header: 'Name', render: c => c.name, sortValue: c => c.name },
          {
            key: 'contract',
            header: 'Contract',
            render: c => {
              const basis = basisLabel(c, byId);
              return (
                <span>
                  <span className="font-mono text-xs">{c.contract.id}</span>
                  {basis ? (
                    <span className="ml-2 rounded border border-line px-1.5 py-0.5 text-[11px] text-fg-secondary" data-testid="curve-basis-label">
                      {basis}
                    </span>
                  ) : null}
                </span>
              );
            },
            sortValue: c => c.contract.id,
          },
          { key: 'ccy', header: 'Currency', render: c => `${c.currency}${c.unit ? `/${c.unit}` : ''}`, sortValue: c => c.currency },
          { key: 'asof', header: 'As of', className: 'whitespace-nowrap', render: c => c.as_of_date, sortValue: c => c.as_of_date },
          {
            key: 'quotes',
            header: 'Quotes',
            align: 'right',
            render: c => `${quoted(c)} of ${c.contract.months.length} months${c.average_quotes.length ? ` + ${c.average_quotes.length} avg` : ''}${linked(c) ? ` (${linked(c)} linked)` : ''}`,
            sortValue: c => quoted(c) + c.average_quotes.length,
          },
          { key: 'updated', header: 'Updated', className: 'whitespace-nowrap text-xs', render: c => formatTimestamp(c.updated_at), sortValue: c => c.updated_at },
        ]}
        rowHref={c => `/commodity-curves/${c.id}`}
        rowActions={lc.actions}
        newLabel="New commodity curve"
        newTo="/commodity-curves/new"
        noun={['commodity curve', 'commodity curves']}
        emptyDescription="Create one from a futures quote sheet, or import a JSON export."
        toolbar={
          <>
            <ImportButton
              testId="commodity-curve-import"
              onFile={async file => {
                try {
                  const n = await importEntityFile(file, 'commodity curve', rows ?? [], body => crud.commodityCurves.create(body as never));
                  setImportResult({ ok: `Imported ${n.created} commodity curve(s); ${n.present} already present.`, error: null });
                  await reload();
                } catch (err) {
                  setImportResult({ ok: null, error: err });
                }
              }}
            />
            <Button onClick={() => downloadJson(datedFileName('commodity-curves'), (rows ?? []).map(bodyOf))} disabled={!rows?.length}>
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
