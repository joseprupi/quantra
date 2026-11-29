// Yield curves and inflation curves: the saved curves of one family.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { EntityListPage, useListLifecycle } from '../../components/entity';
import ImportButton from '../../components/entity/ImportButton';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Notice from '../../components/ui/Notice';
import { Curve, CURVE_ROLES, isTradeOwned, isValueCurvePoint } from '../../lib/types';
import { deleteCurve, exportCurve, generateId, refreshCurves, saveCurve } from '../../lib/storage/curves';
import { curves as curvesApi } from '../../lib/api/crud';
import { unwrapResult } from '../../lib/api/apiError';
import { datedFileName, downloadJson } from '../../lib/download';
import { isLivePublicCurve } from '../../lib/provenance';
import { formatTimestamp } from '../../lib/time';
import { curveUsers } from './curveAdapter';

function construction(c: Curve): string {
  if (c.role === 'inflation') return `${c.inflation_curve?.points?.length ?? 0} instruments`;
  const values = (c.points ?? []).filter(isValueCurvePoint).length;
  return values > 0 ? `${values} values` : `${c.points?.length ?? 0} instruments`;
}

export default function CurvesList() {
  const location = useLocation();
  const mode = location.pathname.startsWith('/inflation-curves') ? 'inflation' : 'yield';
  const base = mode === 'inflation' ? '/inflation-curves' : '/yield-curves';
  const [all, setAll] = useState<Curve[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [showTradeCopies, setShowTradeCopies] = useState(false);
  const [role, setRole] = useState('');
  const [importResult, setImportResult] = useState<{ ok: string | null; error: unknown }>({ ok: null, error: null });

  const reload = useCallback(async () => {
    try {
      setAll([...(await refreshCurves())]);
      setError(null);
    } catch (err) {
      setError(err);
      setAll(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const family = useMemo(
    () => (all === null ? null : all.filter(c => (mode === 'inflation' ? c.role === 'inflation' : c.role !== 'inflation'))),
    [all, mode],
  );
  const tradeCopies = (family ?? []).filter(isTradeOwned).length;

  const lc = useListLifecycle<Curve>({
    thing: mode === 'inflation' ? 'inflation curve' : 'yield curve',
    getId: c => c.id,
    getName: c => c.name,
    rows: all,
    remove: c => deleteCurve(c.id),
    restore: async id => {
      unwrapResult(await curvesApi.restore(id));
    },
    duplicate: async (c, name) => {
      const { owner: _o, ...rest } = c;
      void _o;
      await saveCurve({ ...JSON.parse(JSON.stringify(rest)), id: generateId(), name });
    },
    export: c => exportCurve(c),
    dependants: curveUsers,
    onChanged: () => void reload(),
  });

  return (
    <>
      <EntityListPage<Curve>
        recentlyDeleted={{ entityPath: '/v1/curves', include: row => (row.body?.role === 'inflation') === (mode === 'inflation'), onRestored: () => void reload() }}
        title={mode === 'inflation' ? 'Inflation curves' : 'Yield curves'}
        subtitle={
          mode === 'inflation'
            ? 'Zero and year-on-year inflation curves bootstrapped from inflation swap quotes.'
            : 'Discount, forward and basis curves: bootstrapped from instruments or interpolated from values.'
        }
        items={family}
        error={error}
        onRetry={() => void reload()}
        getId={c => c.id}
        getName={c => c.name}
        searchText={c => `${c.name} ${c.description ?? ''} ${c.currency} ${c.role}`}
        filter={c => (showTradeCopies || !isTradeOwned(c)) && (!role || c.role === role)}
        filters={
          <>
            {mode === 'yield' ? (
              <select value={role} onChange={e => setRole(e.target.value)} aria-label="Curve role" className="rounded-lg border border-line-strong bg-surface-sunken px-3 py-1.5 text-sm text-fg">
                <option value="">All roles</option>
                {CURVE_ROLES.filter(r => r.value !== 'inflation').map(r => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            ) : null}
            {tradeCopies > 0 ? (
              <label className="flex items-center gap-2 text-xs text-fg-muted" title="Saved trades keep their own copies of the curves they price on">
                <input type="checkbox" checked={showTradeCopies} onChange={e => setShowTradeCopies(e.target.checked)} data-testid="show-trade-copies" />
                Show {tradeCopies} copies held by saved trades
              </label>
            ) : null}
          </>
        }
        columns={[
          {
            key: 'name',
            header: 'Name',
            render: c => (
              <span className="inline-flex items-center gap-2">
                {c.name}
                {isLivePublicCurve(c) ? (
                  <span className="rounded-full border border-ok-line bg-ok-tint px-2 py-0.5 text-[11px] font-medium text-ok" title="Built from live public market data, rolled daily">
                    live data
                  </span>
                ) : null}
              </span>
            ),
            sortValue: c => c.name,
          },
          ...(mode === 'yield'
            ? [{ key: 'role', header: 'Role', render: (c: Curve) => CURVE_ROLES.find(r => r.value === c.role)?.label ?? c.role, sortValue: (c: Curve) => c.role }]
            : []),
          { key: 'currency', header: 'Currency', render: c => c.currency, sortValue: c => c.currency },
          { key: 'ref', header: 'Reference date', className: 'whitespace-nowrap', render: c => c.reference_date || '—', sortValue: c => c.reference_date },
          { key: 'built', header: 'Built from', render: construction },
          { key: 'updated', header: 'Updated', className: 'whitespace-nowrap text-xs', render: c => formatTimestamp(c.updatedAt), sortValue: c => c.updatedAt },
        ]}
        rowHref={c => `${base}/${c.id}`}
        rowActions={lc.actions}
        newLabel={mode === 'inflation' ? 'New inflation curve' : 'New yield curve'}
        newTo={`${base}/new`}
        noun={mode === 'inflation' ? ['inflation curve', 'inflation curves'] : ['yield curve', 'yield curves']}
        emptyDescription="Create one, or import a JSON export."
        toolbar={
          <>
            <ImportButton
              testId="curve-import"
              onFile={async file => {
                try {
                  let data: unknown;
                  try {
                    data = JSON.parse(await file.text());
                  } catch {
                    throw new Error(`${file.name} is not valid JSON.`);
                  }
                  const items = (Array.isArray(data) ? data : [data]).filter((c): c is Curve => !!c && typeof c === 'object' && typeof (c as Curve).name === 'string');
                  if (items.length === 0) throw new Error(`${file.name} has no curves.`);
                  const taken = new Set((all ?? []).map(c => c.name.trim().toLowerCase()));
                  let created = 0;
                  let present = 0;
                  for (const c of items) {
                    if (taken.has(c.name.trim().toLowerCase())) {
                      present++;
                      continue;
                    }
                    await saveCurve({ ...c, id: generateId() });
                    taken.add(c.name.trim().toLowerCase());
                    created++;
                  }
                  setImportResult({ ok: `Imported ${created} curve(s); ${present} already present.`, error: null });
                  await reload();
                } catch (err) {
                  setImportResult({ ok: null, error: err });
                }
              }}
            />
            <Button
              onClick={() => downloadJson(datedFileName(mode === 'inflation' ? 'inflation-curves' : 'yield-curves'), (family ?? []).filter(c => !isTradeOwned(c)))}
              disabled={!family?.length}
            >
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
