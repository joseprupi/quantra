// Curve sets: named pricing environments built from saved curves.
import { useCallback, useEffect, useState } from 'react';
import { EntityListPage, useListLifecycle } from '../../components/entity';
import ImportButton from '../../components/entity/ImportButton';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import Notice from '../../components/ui/Notice';
import type { CurveSet } from '../../lib/types';
import { deleteCurveSet, generateCurveSetId, refreshCurveSets, resolveCurveSetRefs, saveCurveSet } from '../../lib/storage/curveSets';
import { refreshCurves } from '../../lib/storage/curves';
import { datedFileName, downloadJson, slugFileName } from '../../lib/download';
import { formatTimestamp } from '../../lib/time';
import { curveSetAdapter } from './curveSetAdapter';

function refsSummary(cs: CurveSet): { text: string; missing: number } {
  const refs = resolveCurveSetRefs(cs);
  const missing = refs.filter(r => r.curve_id && !r.curve).length;
  const roles = refs.filter(r => r.curve).map(r => r.role);
  const counts = roles.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r]: (acc[r] ?? 0) + 1 }), {});
  return { text: Object.entries(counts).map(([r, n]) => `${n} ${r}`).join(', ') || 'none', missing };
}

export default function CurveSetList() {
  const [rows, setRows] = useState<CurveSet[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [importResult, setImportResult] = useState<{ ok: string | null; error: unknown }>({ ok: null, error: null });

  const reload = useCallback(async () => {
    try {
      await refreshCurves();
      setRows([...(await refreshCurveSets())]);
      setError(null);
    } catch (err) {
      setError(err);
      setRows(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const lc = useListLifecycle<CurveSet>({
    thing: 'curve set',
    getId: cs => cs.id,
    getName: cs => cs.name,
    rows,
    remove: cs => deleteCurveSet(cs.id),
    restore: id => curveSetAdapter.restore!(id),
    duplicate: (cs, name) => saveCurveSet({ ...JSON.parse(JSON.stringify(cs)), id: generateCurveSetId(), name }),
    export: cs => downloadJson(slugFileName(cs.name), cs),
    onChanged: () => void reload(),
  });

  return (
    <>
      <EntityListPage<CurveSet>
        recentlyDeleted={{ entityPath: '/v1/curve-sets', onRestored: () => void reload() }}
        title="Curve sets"
        subtitle="Named pricing environments: the discount, forward and inflation curves a trade prices on."
        items={rows}
        error={error}
        onRetry={() => void reload()}
        getId={cs => cs.id}
        getName={cs => cs.name}
        searchText={cs => `${cs.name} ${cs.description ?? ''} ${cs.currency}`}
        columns={[
          { key: 'name', header: 'Name', render: cs => cs.name, sortValue: cs => cs.name },
          { key: 'currency', header: 'Currency', render: cs => cs.currency, sortValue: cs => cs.currency },
          { key: 'asof', header: 'As of', className: 'whitespace-nowrap', render: cs => cs.as_of_date || '—', sortValue: cs => cs.as_of_date },
          {
            key: 'curves',
            header: 'Curves',
            render: cs => {
              const s = refsSummary(cs);
              return (
                <span>
                  {s.text}
                  {s.missing ? <span className="ml-2 text-warn">{s.missing} missing</span> : null}
                </span>
              );
            },
          },
          { key: 'credit', header: 'Credit curves', align: 'right', render: cs => String(cs.credit_curve_ids?.length ?? 0) },
          { key: 'updated', header: 'Updated', className: 'whitespace-nowrap text-xs', render: cs => formatTimestamp(cs.updatedAt), sortValue: cs => cs.updatedAt },
        ]}
        rowHref={cs => `/curve-sets/${cs.id}`}
        rowActions={lc.actions}
        newLabel="New curve set"
        newTo="/curve-sets/new"
        noun={['curve set', 'curve sets']}
        emptyDescription="A curve set groups the curves a trade prices on. Create one, or import a JSON export."
        toolbar={
          <>
            <ImportButton
              testId="curve-set-import"
              onFile={async file => {
                try {
                  let data: unknown;
                  try {
                    data = JSON.parse(await file.text());
                  } catch {
                    throw new Error(`${file.name} is not valid JSON.`);
                  }
                  const items = (Array.isArray(data) ? data : [data]) as CurveSet[];
                  const taken = new Set((rows ?? []).map(r => r.name.trim().toLowerCase()));
                  let created = 0;
                  let present = 0;
                  for (const cs of items) {
                    if (!cs?.name) continue;
                    if (taken.has(cs.name.trim().toLowerCase())) {
                      present++;
                      continue;
                    }
                    await saveCurveSet({ ...cs, id: generateCurveSetId() });
                    taken.add(cs.name.trim().toLowerCase());
                    created++;
                  }
                  setImportResult({ ok: `Imported ${created} curve set(s); ${present} already present.`, error: null });
                  await reload();
                } catch (err) {
                  setImportResult({ ok: null, error: err });
                }
              }}
            />
            <Button onClick={() => downloadJson(datedFileName('curve-sets'), rows ?? [])} disabled={!rows?.length}>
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
