// Volatility → Vol surfaces: every saved surface, swaption and equity, the
// portal editor's shapes and the engine's fits, on the shared list page.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { EntityListPage, useListLifecycle } from '../../../components/entity';
import { buttonClass } from '../../../components/ui/Button';
import { volSurfaces as volSurfacesApi } from '../../../lib/api/crud';
import { unwrapResult } from '../../../lib/api/apiError';
import { refreshVolSurfaces } from '../../../lib/storage/volSurfaces';
import { downloadJson, slugFileName } from '../../../lib/download';
import { formatTimestamp } from '../../../lib/time';
import { useAsOfDate } from '../../../hooks/useAsOfDate';
import SurfaceKindChip from './SurfaceKindChip';
import {
  SURFACE_TYPE_OPTIONS,
  VOL_SURFACES_PATH,
  isEngineShaped,
  listVolSurfaceRows,
  referenceDate,
  surfaceDependentNames,
  surfaceFamily,
  surfaceType,
  surfaceTypeLabel,
  underlyingOf,
  volSurfacePageHref,
  type VolSurfaceRow,
} from './volSurfaceRows';

const SELECT = 'rounded-lg border border-line-strong bg-surface-sunken px-3 py-1.5 text-sm text-fg';

/** A copy under a new name; the editor's business id follows the name. */
export function copyPayload(row: VolSurfaceRow, name: string): Record<string, unknown> {
  const payload = JSON.parse(JSON.stringify(row.payload ?? {})) as Record<string, unknown>;
  delete payload.seed_example;
  if (!isEngineShaped(row)) {
    if ('local_id' in payload) payload.local_id = name;
    if ('id' in payload) payload.id = name;
  }
  return payload;
}

export default function VolSurfacesList() {
  const [rows, setRows] = useState<VolSurfaceRow[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [family, setFamily] = useState('');
  const [type, setType] = useState('');
  const { asOfDate } = useAsOfDate();

  const reload = useCallback(async () => {
    try {
      setRows(await listVolSurfaceRows());
      setError(null);
    } catch (err) {
      setError(err);
      setRows(prev => prev ?? []);
    }
    // The workbench reads the same rows through its cache.
    void refreshVolSurfaces().catch(() => undefined);
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const lc = useListLifecycle<VolSurfaceRow>({
    thing: 'vol surface',
    getId: r => r.id,
    getName: r => r.name,
    rows,
    remove: async r => {
      unwrapResult(await volSurfacesApi.delete(r.id));
    },
    restore: async id => {
      unwrapResult(await volSurfacesApi.restore(id));
    },
    duplicate: async (r, name) => {
      unwrapResult(await volSurfacesApi.create({ name, kind: r.kind, payload: copyPayload(r, name) } as never));
    },
    export: r => downloadJson(slugFileName(r.name), { name: r.name, kind: r.kind, payload: r.payload }),
    dependants: r => surfaceDependentNames(r.id),
    onChanged: () => void reload(),
  });

  return (
    <>
      <EntityListPage<VolSurfaceRow>
        testId="vol-surfaces-list"
        title="Vol surfaces"
        subtitle="Every saved volatility surface: swaption matrices, cubes and SABR parameters, equity constants, grids and SVI / eSSVI fits. Open one to see its parameters, history and the trades that use it."
        items={rows}
        error={error}
        onRetry={() => void reload()}
        getId={r => r.id}
        getName={r => r.name}
        searchText={r => `${r.name} ${surfaceTypeLabel(r)} ${underlyingOf(r) ?? ''} ${r.kind}`}
        filter={r => (!family || surfaceFamily(r) === family) && (!type || surfaceType(r) === type)}
        filters={
          <>
            <select value={family} onChange={e => setFamily(e.target.value)} aria-label="Family" className={SELECT} data-testid="vs-family-filter">
              <option value="">Swaption and equity</option>
              <option value="swaption">Swaption</option>
              <option value="equity">Equity</option>
            </select>
            <select value={type} onChange={e => setType(e.target.value)} aria-label="Kind" className={SELECT} data-testid="vs-kind-filter">
              <option value="">All kinds</option>
              {SURFACE_TYPE_OPTIONS.map(o => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </>
        }
        columns={[
          { key: 'name', header: 'Name', render: r => r.name, sortValue: r => r.name },
          { key: 'kind', header: 'Kind', render: r => <SurfaceKindChip row={r} />, sortValue: r => surfaceTypeLabel(r) },
          { key: 'underlying', header: 'Underlying / index', render: r => underlyingOf(r) ?? '—', sortValue: r => underlyingOf(r) },
          {
            key: 'ref',
            header: 'Reference date',
            className: 'whitespace-nowrap',
            render: r => {
              const d = referenceDate(r);
              if (!d) return '—';
              const later = !!asOfDate && d > asOfDate;
              return (
                <span className="inline-flex items-center gap-2">
                  {d}
                  {later ? (
                    <span className="rounded-full border border-warn-line bg-warn-tint px-2 py-0.5 text-[11px] text-warn" title={`Dated after the workspace As-Of ${asOfDate}: it cannot price at that date`}>
                      after As-Of
                    </span>
                  ) : null}
                </span>
              );
            },
            sortValue: r => referenceDate(r),
          },
          { key: 'version', header: 'Version', align: 'right', render: r => (r.version ? `v${r.version}` : '—'), sortValue: r => r.version },
          { key: 'updated', header: 'Updated', className: 'whitespace-nowrap text-xs', render: r => formatTimestamp(r.updated_at), sortValue: r => r.updated_at },
        ]}
        defaultSort={{ key: 'name', dir: 'asc' }}
        rowHref={r => volSurfacePageHref(r.id)}
        rowActions={lc.actions}
        newLabel="New swaption surface"
        newTo="/vol-workbench?surface=new"
        noun={['surface', 'surfaces']}
        emptyDescription="Create a swaption surface in the Vol workbench, or fit an equity surface from option quotes."
        toolbar={
          <Link to="/vol-workbench?area=equity" className={buttonClass('secondary')} data-testid="vs-fit-equity">
            Fit equity surface from quotes
          </Link>
        }
        notices={lc.notices}
        recentlyDeleted={{ entityPath: VOL_SURFACES_PATH, onRestored: () => void reload() }}
      />
      {lc.dialog}
    </>
  );
}
