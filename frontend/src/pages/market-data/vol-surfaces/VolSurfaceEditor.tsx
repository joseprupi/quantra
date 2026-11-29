// One saved vol surface on the shared editor frame: its parameters or grid
// (editable for a constant surface, read-only for grids, SABR and engine
// fits, which their workbench areas edit), what uses it, its history, and
// the doors to the Vol workbench (open it, validate an equity fit).
import { useEffect, useState, type ReactNode } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { EntityEditorShell, useEntityEditor, type EntityAdapter } from '../../../components/entity';
import { buttonClass } from '../../../components/ui/Button';
import NumberField from '../../../components/ui/NumberField';
import { Card, Field, inputClass } from '../../../components/ui/Field';
import { volSurfaces as volSurfacesApi } from '../../../lib/api/crud';
import { unwrapResult } from '../../../lib/api/apiError';
import { isUuid } from '../../../lib/ids';
import { refreshVolSurfaces } from '../../../lib/storage/volSurfaces';
import { downloadJson, slugFileName } from '../../../lib/download';
import { formatTimestamp } from '../../../lib/time';
import { useAsOfDate } from '../../../hooks/useAsOfDate';
import SurfaceKindChip from './SurfaceKindChip';
import SurfaceSummary from './SurfaceSummary';
import { copyPayload } from './VolSurfacesList';
import {
  DEPENDENTS_LIMIT,
  VOL_SURFACES_PATH,
  baseOf,
  getVolSurfaceRow,
  isSimpleEditable,
  referenceDate,
  surfaceDependentNames,
  surfaceDependents,
  surfaceFamily,
  underlyingOf,
  validateHref,
  volSurfacePageHref,
  workbenchHref,
  type SurfaceDependent,
  type VolSurfaceRow,
} from './volSurfaceRows';

async function afterWrite<T>(value: T): Promise<T> {
  // Keep the workbench's cache (pickers, product pages) in step.
  await refreshVolSurfaces().catch(() => undefined);
  return value;
}

export const volSurfaceAdapter: EntityAdapter<VolSurfaceRow> = {
  thing: 'vol surface',
  listPath: '/vol-surfaces',
  editorPath: id => volSurfacePageHref(id),
  getId: r => (isUuid(r.id) ? r.id : undefined),
  getName: r => r.name,
  setName: (r, name) => ({ ...r, name }),
  load: id => (isUuid(id) ? getVolSurfaceRow(id) : Promise.resolve(null)),
  // New surfaces are made in the Vol workbench (the /new route redirects there).
  blank: () => ({ id: '', name: '', kind: 'SwaptionVolSpec', payload: { base: {} } }),
  async create(draft, { reason }) {
    const payload = draft.id ? copyPayload(draft, draft.name.trim()) : draft.payload;
    const row = unwrapResult(await volSurfacesApi.create({ name: draft.name.trim(), kind: draft.kind, payload } as never, { changeReason: reason }));
    return afterWrite(row as unknown as VolSurfaceRow);
  },
  async update(draft, _saved, { reason }) {
    const row = unwrapResult(await volSurfacesApi.patch(draft.id, { name: draft.name, payload: draft.payload } as never, { changeReason: reason }));
    return afterWrite(row as unknown as VolSurfaceRow);
  },
  async remove(saved) {
    unwrapResult(await volSurfacesApi.delete(saved.id));
    await afterWrite(null);
  },
  async restore(id) {
    unwrapResult(await volSurfacesApi.restore(id));
    await afterWrite(null);
  },
  comparable: r => ({ name: r.name, payload: r.payload }),
  validate(r) {
    if (!r.name.trim()) return 'Enter a name.';
    if (!isSimpleEditable(r)) return null;
    const base = baseOf(r);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(base.reference_date ?? ''))) return 'Enter the reference date.';
    if (typeof base.constant_vol !== 'number' || !(base.constant_vol > 0)) return 'Enter a volatility above zero.';
    return null;
  },
};

export default function VolSurfaceEditor() {
  const { id } = useParams();
  const editor = useEntityEditor(volSurfaceAdapter, id === 'new' ? undefined : id);
  if (id === 'new') return <Navigate to="/vol-workbench?surface=new" replace />;
  const saved = editor.saved;
  const validate = saved ? validateHref(saved) : undefined;
  return (
    <EntityEditorShell<VolSurfaceRow>
      editor={editor}
      listLabel="Vol surfaces"
      kindLabel="Vol surface"
      subtitle={saved ? <SurfaceKindChip row={saved} /> : undefined}
      width="full"
      nameInHeader={false}
      renamable={false}
      history={{ entityPath: VOL_SURFACES_PATH, restoreKeys: ['name', 'kind', 'payload'] }}
      onExport={r => downloadJson(slugFileName(r.name), { name: r.name, kind: r.kind, payload: r.payload })}
      dependants={r => surfaceDependentNames(r.id)}
      extraActions={
        saved ? (
          <>
            <Link to={workbenchHref(saved)} className={buttonClass('secondary')} data-testid="vs-open-workbench">
              Open in workbench
            </Link>
            {validate ? (
              <Link to={validate} className={buttonClass('secondary')} data-testid="vs-validate">
                Validate
              </Link>
            ) : null}
          </>
        ) : null
      }
    >
      {draft => <SurfaceBody key={editor.revision} row={draft} onChange={editor.setDraft} />}
    </EntityEditorShell>
  );
}

function SurfaceBody({ row, onChange }: { row: VolSurfaceRow; onChange: (update: (r: VolSurfaceRow) => VolSurfaceRow) => void }) {
  const { asOfDate } = useAsOfDate();
  const ref = referenceDate(row);
  const editable = isSimpleEditable(row);
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        {editable ? <ConstantFields row={row} onChange={onChange} /> : null}
        {!editable ? (
          <p className="rounded-lg border border-line bg-surface-sunken p-3 text-xs text-fg-muted" data-testid="vs-readonly-note">
            {row.payload?.provenance || surfaceFamily(row) === 'equity'
              ? 'Read only here: this surface is a fit from option quotes. Refit it in the Vol workbench (Equity from option quotes); Validate checks it against a sheet.'
              : 'Read only here: edit the grid or the parameters in the Vol workbench.'}
          </p>
        ) : null}
        <SurfaceSummary row={row} conventions={!editable} />
      </div>
      <div className="space-y-6">
        <Card title="Surface">
          <dl className="space-y-2 text-sm" data-testid="vs-facts">
            <Fact label="Kind" value={<SurfaceKindChip row={row} />} />
            <Fact label="Underlying / index" value={underlyingOf(row) ?? '—'} />
            <Fact
              label="Reference date"
              value={
                <>
                  {ref ?? '—'}
                  {ref && asOfDate && ref > asOfDate ? <span className="ml-2 text-xs text-warn">after the workspace As-Of {asOfDate}</span> : null}
                </>
              }
            />
            <Fact label="Version" value={row.version ? `v${row.version}` : '—'} />
            <Fact label="Updated" value={formatTimestamp(row.updated_at)} />
          </dl>
        </Card>
        {isUuid(row.id) ? <UsedBy id={row.id} /> : null}
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-right text-fg">{value}</dd>
    </div>
  );
}

const VOL_TYPES = [
  { value: 'Normal', label: 'Normal (bp)' },
  { value: 'Lognormal', label: 'Lognormal (%)' },
  { value: 'ShiftedLognormal', label: 'Shifted lognormal (%)' },
];

/** The one number of a constant surface and its conventions. */
function ConstantFields({ row, onChange }: { row: VolSurfaceRow; onChange: (update: (r: VolSurfaceRow) => VolSurfaceRow) => void }) {
  const base = baseOf(row);
  const swaption = surfaceFamily(row) === 'swaption';
  const volType = String(base.volatility_type ?? (swaption ? 'Normal' : 'Lognormal'));
  const setBase = (patch: Record<string, unknown>) =>
    onChange(r => {
      const next = { ...baseOf(r), ...patch };
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
      return { ...r, payload: { ...r.payload, base: next } };
    });
  const normal = swaption && volType === 'Normal';
  return (
    <Card title="Constant volatility" description="One volatility for every expiry, tenor and strike.">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Volatility" unit={normal ? 'bp' : '%'} htmlFor="vs-constant-vol">
          <NumberField id="vs-constant-vol" value={typeof base.constant_vol === 'number' ? base.constant_vol : null} unit={normal ? 'bp' : '%'} onChange={v => setBase({ constant_vol: v ?? undefined })} data-testid="vs-constant-vol" />
        </Field>
        <Field label="Reference date" htmlFor="vs-ref-date">
          <input id="vs-ref-date" type="date" value={String(base.reference_date ?? '')} onChange={e => setBase({ reference_date: e.target.value || undefined })} className={inputClass} data-testid="vs-ref-date" />
        </Field>
        {swaption ? (
          <Field label="Volatility type" htmlFor="vs-vol-type">
            <select id="vs-vol-type" value={volType} onChange={e => setBase({ volatility_type: e.target.value, displacement: e.target.value === 'ShiftedLognormal' ? (base.displacement ?? 0) : undefined })} className={inputClass} data-testid="vs-vol-type">
              {VOL_TYPES.map(t => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {swaption && volType === 'ShiftedLognormal' ? (
          <Field label="Displacement" unit="%" htmlFor="vs-displacement">
            <NumberField id="vs-displacement" value={typeof base.displacement === 'number' ? base.displacement : null} unit="%" onChange={v => setBase({ displacement: v ?? 0 })} />
          </Field>
        ) : null}
        <Field label="Calendar">
          <input value={String(base.calendar ?? '')} readOnly className={inputClass} />
        </Field>
        <Field label="Day counter">
          <input value={String(base.day_counter ?? '')} readOnly className={inputClass} />
        </Field>
      </div>
      <p className="mt-3 text-xs text-fg-muted">Calendar, day counter and business-day convention are edited in the Vol workbench.</p>
    </Card>
  );
}

/** Trades and models that reference this surface by its id. */
function UsedBy({ id }: { id: string }) {
  const [items, setItems] = useState<SurfaceDependent[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    surfaceDependents(id)
      .then(list => alive && setItems(list))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [id]);
  return (
    <Card title="Used by" description="Saved trades and models that reference this surface.">
      <div data-testid="vs-used-by">
        {failed ? (
          <p className="text-xs text-fg-muted">Could not read what uses this surface.</p>
        ) : items === null ? (
          <p className="text-xs text-fg-muted">Loading…</p>
        ) : items.length === 0 ? (
          <p className="text-xs text-fg-muted">Nothing saved uses it.</p>
        ) : (
          <>
            <ul className="max-h-72 space-y-1 overflow-auto text-sm">
              {items.map(d => (
                <li key={`${d.entity}-${d.id}`} className="flex items-baseline gap-2" data-testid="vs-used-by-item">
                  <span className="shrink-0 text-xs text-fg-muted">{d.label}</span>
                  {d.href ? (
                    <Link to={d.href} className="truncate text-info hover:underline">
                      {d.name}
                    </Link>
                  ) : (
                    <span className="truncate">{d.name}</span>
                  )}
                </li>
              ))}
            </ul>
            {items.length >= DEPENDENTS_LIMIT ? <p className="mt-2 text-xs text-fg-muted">The first {DEPENDENTS_LIMIT} are listed.</p> : null}
          </>
        )}
      </div>
    </Card>
  );
}
