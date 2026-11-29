// Spot prices: saved spot assessments with forward prices by date.
import { useCallback, useEffect, useState } from 'react';
import { EntityListPage, useListLifecycle } from '../../../components/entity';
import ImportButton from '../../../components/entity/ImportButton';
import Button from '../../../components/ui/Button';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import Notice from '../../../components/ui/Notice';
import * as crud from '../../../lib/api/crud';
import { unwrapResult } from '../../../lib/api/apiError';
import { COMMODITY_SPOT_PRICES_PATH, spotBasisOf, type SpotPriceResponse } from '../../../lib/api/commodities';
import { datedFileName, downloadJson, slugFileName } from '../../../lib/download';
import { formatTimestamp } from '../../../lib/time';
import { dependentNames, listAll } from './adapters';
import { importEntityFile } from './importFile';
import { spotBodyFromForm, spotFormFromApi } from './spotForm';

const bodyOf = (s: SpotPriceResponse) => spotBodyFromForm(spotFormFromApi(s));

export default function SpotPricesList() {
  const [rows, setRows] = useState<SpotPriceResponse[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [importResult, setImportResult] = useState<{ ok: string | null; error: unknown }>({ ok: null, error: null });

  const reload = useCallback(async () => {
    try {
      setRows(await listAll<SpotPriceResponse>(crud.commoditySpotPrices as never));
      setError(null);
    } catch (err) {
      setError(err);
      setRows(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const lc = useListLifecycle<SpotPriceResponse>({
    thing: 'spot price',
    getId: s => s.id,
    getName: s => s.name,
    rows,
    remove: async s => {
      unwrapResult(await crud.commoditySpotPrices.delete(s.id));
    },
    restore: async id => {
      unwrapResult(await crud.commoditySpotPrices.restore(id));
    },
    duplicate: async (s, name) => {
      unwrapResult(await crud.commoditySpotPrices.create({ ...bodyOf(s), name } as never));
    },
    export: s => downloadJson(slugFileName(s.name), [bodyOf(s)]),
    dependants: s => dependentNames(COMMODITY_SPOT_PRICES_PATH, s.id),
    onChanged: () => void reload(),
  });

  return (
    <>
      <EntityListPage<SpotPriceResponse>
        recentlyDeleted={{ entityPath: COMMODITY_SPOT_PRICES_PATH, onRestored: () => void reload() }}
        title="Spot prices"
        subtitle="Spot assessments with forward prices by date, read by spot legs of commodity swaps."
        items={rows}
        error={error}
        onRetry={() => void reload()}
        getId={s => s.id}
        getName={s => s.name}
        searchText={s => `${s.name} ${s.currency} ${s.unit ?? ''}`}
        columns={[
          {
            key: 'name',
            header: 'Name',
            render: s => {
              const b = spotBasisOf(s);
              const base = b ? (rows ?? []).find(x => x.id === b.base_commodity_spot_price_id) : undefined;
              return (
                <span>
                  {s.name}
                  {b ? (
                    <span className="ml-2 rounded border border-line px-1.5 py-0.5 text-[11px] text-fg-secondary" data-testid="spot-basis-label">
                      basis to {base ? base.name : 'a spot price that is not available'}
                    </span>
                  ) : null}
                </span>
              );
            },
            sortValue: s => s.name,
          },
          { key: 'ccy', header: 'Currency', render: s => `${s.currency}${s.unit ? `/${s.unit}` : ''}`, sortValue: s => s.currency },
          { key: 'asof', header: 'As of', className: 'whitespace-nowrap', render: s => s.as_of_date, sortValue: s => s.as_of_date },
          { key: 'interp', header: 'Interpolation', render: s => `${s.interpolation}${s.extrapolate_flat ? ', flat beyond' : ''}`, sortValue: s => s.interpolation },
          { key: 'points', header: 'Points', align: 'right', render: s => String(s.points.length), sortValue: s => s.points.length },
          { key: 'updated', header: 'Updated', className: 'whitespace-nowrap text-xs', render: s => formatTimestamp(s.updated_at), sortValue: s => s.updated_at },
        ]}
        rowHref={s => `/commodity-spot-prices/${s.id}`}
        rowActions={lc.actions}
        newLabel="New spot price"
        newTo="/commodity-spot-prices/new"
        noun={['spot price', 'spot prices']}
        emptyDescription="Create one with its forward points, or import a JSON export."
        toolbar={
          <>
            <ImportButton
              testId="spot-price-import"
              onFile={async file => {
                try {
                  const n = await importEntityFile(file, 'spot price', rows ?? [], body => crud.commoditySpotPrices.create(body as never));
                  setImportResult({ ok: `Imported ${n.created} spot price(s); ${n.present} already present.`, error: null });
                  await reload();
                } catch (err) {
                  setImportResult({ ok: null, error: err });
                }
              }}
            />
            <Button onClick={() => downloadJson(datedFileName('spot-prices'), (rows ?? []).map(bodyOf))} disabled={!rows?.length}>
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
