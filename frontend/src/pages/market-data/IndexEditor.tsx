// Index editor: one term-rate, overnight or inflation index and its fixings.
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { EntityEditorShell, useEntityEditor } from '../../components/entity';
import Button from '../../components/ui/Button';
import NumberField from '../../components/ui/NumberField';
import { Card, Field, inputClass } from '../../components/ui/Field';
import {
  BUSINESS_DAY_CONVENTIONS,
  CALENDARS,
  CURRENCIES,
  DAY_COUNTERS,
  FREQUENCIES,
  IBOR_FAMILIES,
  OVERNIGHT_INDICES,
  TIME_UNITS,
} from '../../lib/types';
import { downloadJson, slugFileName } from '../../lib/download';
import { blankIndex, indexAdapter, indexSpec, indexUsers, INDEX_TYPE_LABEL, type IndexForm } from './indexAdapter';

export default function IndexEditor() {
  const { id } = useParams();
  const editor = useEntityEditor(indexAdapter, id);
  return (
    <EntityEditorShell<IndexForm>
      editor={editor}
      listLabel="Indices"
      kindLabel="Index"
      subtitle="Rate or inflation index definition and its past fixings"
      nameInHeader={false}
      renamable={false}
      nameLabel="Index ID"
      history={{ entityPath: '/v1/indices', restoreKeys: ['name', 'kind', 'currency', 'calendar', 'day_counter', 'body'] }}
      onExport={f => downloadJson(slugFileName(f.id), [indexSpec(f)])}
      dependants={indexUsers}
    >
      {draft => <IndexFields form={draft} isNew={editor.isNew} onChange={editor.setDraft} />}
    </EntityEditorShell>
  );
}

function IndexFields({ form, isNew, onChange }: { form: IndexForm; isNew: boolean; onChange: (u: (f: IndexForm) => IndexForm) => void }) {
  const set = (patch: Partial<IndexForm>) => onChange(f => ({ ...f, ...patch }));
  const isRate = form.type !== 'Inflation';
  const [fixDate, setFixDate] = useState('');
  const [fixValue, setFixValue] = useState<number | null>(null);
  const fixings = form.fixings ?? [];

  const addFixing = () => {
    if (!fixDate || fixValue === null) return;
    onChange(f => ({
      ...f,
      fixings: [...(f.fixings ?? []).filter(x => x.date !== fixDate), { date: fixDate, value: fixValue }].sort((a, b) => a.date.localeCompare(b.date)),
    }));
    setFixValue(null);
  };

  return (
    <div className="space-y-6">
      <Card title="Definition">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field
            label="Index ID"
            htmlFor="idx-id"
            required
            hint={isNew ? 'e.g. EURIBOR_6M. Letters, digits, "_", "-" and "."; curves and trades refer to it, so it cannot change after the first save.' : 'Fixed: curves and trades refer to this ID.'}
          >
            <input id="idx-id" value={form.id} onChange={e => set({ id: e.target.value })} disabled={!isNew} placeholder="EURIBOR_6M" className={`${inputClass} font-mono`} data-testid="idx-id" />
          </Field>
          <Field label="Type" htmlFor="idx-type">
            <select
              id="idx-type"
              value={form.type}
              disabled={!isNew}
              onChange={e => onChange(f => ({ ...blankIndex(e.target.value as IndexForm['type']), id: f.id, description: f.description, fixings: f.fixings }))}
              className={inputClass}
            >
              {Object.entries(INDEX_TYPE_LABEL).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Description" htmlFor="idx-desc">
            <input id="idx-desc" value={form.description ?? ''} onChange={e => set({ description: e.target.value })} className={inputClass} />
          </Field>

          {form.type === 'IBOR' ? (
            <>
              <Field label="Family" htmlFor="idx-family">
                <select id="idx-family" value={form.family ?? 'Euribor'} onChange={e => set({ family: e.target.value })} className={inputClass}>
                  {IBOR_FAMILIES.map(f => (
                    <option key={f}>{f}</option>
                  ))}
                </select>
              </Field>
              <Field label="Tenor">
                <div className="flex gap-2">
                  <NumberField integer min={1} value={form.tenor_number ?? null} onChange={v => v !== null && set({ tenor_number: v })} className="w-24 shrink-0" aria-label="Tenor length" />
                  <select value={form.tenor_time_unit ?? 'Months'} onChange={e => set({ tenor_time_unit: e.target.value })} className={inputClass} aria-label="Tenor unit">
                    {TIME_UNITS.filter(u => ['Days', 'Weeks', 'Months', 'Years'].includes(u)).map(u => (
                      <option key={u}>{u}</option>
                    ))}
                  </select>
                </div>
              </Field>
            </>
          ) : null}
          {form.type === 'Overnight' ? (
            <Field label="Overnight rate" htmlFor="idx-on">
              <select id="idx-on" value={form.overnight_name ?? 'ESTR'} onChange={e => set({ overnight_name: e.target.value })} className={inputClass}>
                {OVERNIGHT_INDICES.map(o => (
                  <option key={o}>{o}</option>
                ))}
              </select>
            </Field>
          ) : null}
          {isRate ? (
            <Field label="Business-day convention" htmlFor="idx-bdc">
              <select id="idx-bdc" value={form.business_day_convention ?? 'ModifiedFollowing'} onChange={e => set({ business_day_convention: e.target.value })} className={inputClass}>
                {BUSINESS_DAY_CONVENTIONS.map(b => (
                  <option key={b}>{b}</option>
                ))}
              </select>
            </Field>
          ) : null}
          {form.type === 'Inflation' ? (
            <>
              <Field label="Family name" htmlFor="idx-fam">
                <input id="idx-fam" value={form.family_name ?? ''} onChange={e => set({ family_name: e.target.value })} className={inputClass} />
              </Field>
              <Field label="Kind" htmlFor="idx-kind">
                <select id="idx-kind" value={form.kind ?? 'ZeroInflation'} onChange={e => set({ kind: e.target.value as IndexForm['kind'] })} className={inputClass}>
                  <option value="ZeroInflation">Zero coupon</option>
                  <option value="YoYInflation">Year on year</option>
                </select>
              </Field>
              <Field label="Frequency" htmlFor="idx-freq">
                <select id="idx-freq" value={form.frequency ?? 'Monthly'} onChange={e => set({ frequency: e.target.value })} className={inputClass}>
                  {FREQUENCIES.map(f => (
                    <option key={f}>{f}</option>
                  ))}
                </select>
              </Field>
              {(['availability_lag', 'observation_lag'] as const).map(key => (
                <Field key={key} label={key === 'availability_lag' ? 'Availability lag' : 'Observation lag'}>
                  <div className="flex gap-2">
                    <NumberField
                      integer
                      min={0}
                      value={form[key]?.n ?? 0}
                      onChange={v => v !== null && set({ [key]: { ...(form[key] ?? { n: 0, unit: 'Months' }), n: v } } as Partial<IndexForm>)}
                      className="w-24 shrink-0"
                      aria-label={`${key === 'availability_lag' ? 'Availability' : 'Observation'} lag length`}
                    />
                    <select value={form[key]?.unit ?? 'Months'} onChange={e => set({ [key]: { ...(form[key] ?? { n: 0, unit: 'Months' }), unit: e.target.value } } as Partial<IndexForm>)} className={inputClass} aria-label="Lag unit">
                      {TIME_UNITS.map(u => (
                        <option key={u}>{u}</option>
                      ))}
                    </select>
                  </div>
                </Field>
              ))}
              <div className="flex items-end gap-4 pb-2 text-sm text-fg-secondary">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={form.interpolated ?? true} onChange={e => set({ interpolated: e.target.checked })} /> Interpolated
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={form.revised ?? false} onChange={e => set({ revised: e.target.checked })} /> Revised
                </label>
              </div>
              {form.kind === 'YoYInflation' ? (
                <Field label="Zero index it is built on" htmlFor="idx-yoy" required>
                  <input id="idx-yoy" value={form.underlying_zero_index_id ?? ''} onChange={e => set({ underlying_zero_index_id: e.target.value })} className={`${inputClass} font-mono`} placeholder="e.g. EUHICP" />
                </Field>
              ) : null}
            </>
          ) : null}
          <Field label="Currency" htmlFor="idx-ccy">
            <select id="idx-ccy" value={form.currency ?? 'EUR'} onChange={e => set({ currency: e.target.value })} className={inputClass}>
              {CURRENCIES.map(c => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </Field>
          {isRate ? (
            <Field label="Fixing days" unit="business days">
              <NumberField integer min={0} value={form.fixing_days} onChange={v => v !== null && set({ fixing_days: v })} aria-label="Fixing days" />
            </Field>
          ) : null}
          <Field label="Calendar" htmlFor="idx-cal">
            <select id="idx-cal" value={form.calendar} onChange={e => set({ calendar: e.target.value })} className={inputClass}>
              {CALENDARS.map(c => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </Field>
          <Field label="Day count" htmlFor="idx-dc">
            <select id="idx-dc" value={form.day_counter} onChange={e => set({ day_counter: e.target.value })} className={inputClass}>
              {DAY_COUNTERS.map(d => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </Field>
          {form.type === 'IBOR' ? (
            <label className="flex items-end gap-2 pb-2 text-sm text-fg-secondary">
              <input type="checkbox" checked={form.end_of_month ?? false} onChange={e => set({ end_of_month: e.target.checked })} /> End of month
            </label>
          ) : null}
        </div>
      </Card>

      <Card title="Fixings" description={isRate ? 'Past values of the rate, in percent. Needed to price trades whose current coupon has already fixed.' : 'Past index levels (e.g. 117.3).'}>
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <Field label="Date" htmlFor="fix-date">
            <input id="fix-date" type="date" value={fixDate} onChange={e => setFixDate(e.target.value)} className={inputClass} />
          </Field>
          <Field label="Value" unit={isRate ? 'percent' : 'index level'}>
            <NumberField value={fixValue} unit={isRate ? '%' : ''} onChange={setFixValue} aria-label="Fixing value" className="w-40" />
          </Field>
          <Button onClick={addFixing} disabled={!fixDate || fixValue === null}>
            Add fixing
          </Button>
        </div>
        {fixings.length ? (
          <table className="w-full max-w-md text-sm">
            <thead>
              <tr className="text-left text-xs text-fg-muted">
                <th className="pb-1 font-medium">Date</th>
                <th className="pb-1 text-right font-medium">Value</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {fixings.map(f => (
                <tr key={f.date} className="border-t border-line-subtle">
                  <td className="py-1 font-mono">{f.date}</td>
                  <td className="py-1 text-right tabular-nums">{isRate ? `${Number((f.value * 100).toPrecision(12))} %` : f.value}</td>
                  <td className="py-1 text-right">
                    <Button size="sm" variant="ghost" onClick={() => onChange(x => ({ ...x, fixings: (x.fixings ?? []).filter(y => y.date !== f.date) }))}>
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-xs text-fg-muted">No fixings.</p>
        )}
      </Card>
    </div>
  );
}
