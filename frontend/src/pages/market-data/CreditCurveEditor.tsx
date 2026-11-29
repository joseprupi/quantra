// Credit curve editor: one CDS hazard-rate or par-spread term structure.
import { useParams } from 'react-router-dom';
import { EntityEditorShell, useEntityEditor } from '../../components/entity';
import Button from '../../components/ui/Button';
import NumberField from '../../components/ui/NumberField';
import { Card, Field, inputClass } from '../../components/ui/Field';
import { CURRENCIES, TIME_UNITS, TimeUnit } from '../../lib/types';
import type { CreditCurvePoint } from '../../lib/storage/creditCurves';
import { downloadJson, slugFileName } from '../../lib/download';
import { idFromName } from '../../lib/ids';
import { creditCurveAdapter, creditCurveUsers, type CreditCurveForm } from './creditCurveAdapter';

const SOURCES: Array<{ value: 'manual' | 'flat'; label: string; description: string }> = [
  { value: 'manual', label: 'Par spreads', description: 'Bootstrap the hazard rates from par CDS spreads by tenor.' },
  { value: 'flat', label: 'Flat hazard rate', description: 'One constant hazard rate for every maturity.' },
];

export default function CreditCurveEditor() {
  const { id } = useParams();
  const editor = useEntityEditor(creditCurveAdapter, id);

  return (
    <EntityEditorShell<CreditCurveForm>
      editor={editor}
      listLabel="Credit curves"
      kindLabel="Credit curve"
      subtitle="Hazard-rate or par-spread term structure for CDS pricing"
      history={{ entityPath: '/v1/credit-curves', restoreKeys: ['name', 'reference_entity', 'currency', 'seniority', 'source', 'recovery_rate', 'body'] }}
      onExport={f => downloadJson(slugFileName(f.name || f.id), [creditCurveAdapter.comparable!(f)])}
      dependants={creditCurveUsers}
      namePlaceholder="Name, e.g. EUR corporate senior"
    >
      {draft => <CreditCurveFields form={draft} isNew={editor.isNew} onChange={editor.setDraft} />}
    </EntityEditorShell>
  );
}

function CreditCurveFields({
  form,
  isNew,
  onChange,
}: {
  form: CreditCurveForm;
  isNew: boolean;
  onChange: (update: (f: CreditCurveForm) => CreditCurveForm) => void;
}) {
  const set = (patch: Partial<CreditCurveForm>) => onChange(f => ({ ...f, ...patch }));
  const points = form.points ?? [];
  const setPoint = (index: number, patch: Partial<CreditCurvePoint>) =>
    onChange(f => ({ ...f, points: (f.points ?? []).map((p, i) => (i === index ? { ...p, ...patch } : p)) }));

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        <Card title="Curve">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="ID"
              htmlFor="cc-id"
              hint={isNew ? 'Letters, digits, "_", "-" and "." only. Curve sets and trades refer to this ID; it cannot change after the first save.' : 'Fixed: curve sets and trades refer to this ID.'}
            >
              <input
                id="cc-id"
                value={form.id}
                placeholder={idFromName(form.name ?? '', 'credit_curve')}
                onChange={e => set({ id: e.target.value })}
                disabled={!isNew}
                className={`${inputClass} font-mono`}
                data-testid="cc-id"
              />
            </Field>
            <Field label="Currency" htmlFor="cc-ccy">
              <select id="cc-ccy" value={form.currency ?? 'EUR'} onChange={e => set({ currency: e.target.value })} className={inputClass}>
                {CURRENCIES.map(c => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </Field>
            <Field label="Reference entity" htmlFor="cc-ref">
              <input id="cc-ref" value={form.reference_entity ?? ''} onChange={e => set({ reference_entity: e.target.value })} placeholder="e.g. EUR_CORP" className={inputClass} />
            </Field>
            <Field label="Seniority" htmlFor="cc-sen">
              <input id="cc-sen" value={form.seniority ?? ''} onChange={e => set({ seniority: e.target.value })} placeholder="e.g. SeniorUnsecured" className={inputClass} />
            </Field>
          </div>
        </Card>

        <Card title="Built from">
          {form.legacyQuoteIds ? (
            <p className="mb-3 text-xs text-warn" data-testid="legacy-quote-book-note">
              This curve was saved with quote ids, which cannot be priced (credit curves need explicit spreads). It is shown as par spreads: enter
              the spreads and save.
            </p>
          ) : null}
          <div className="mb-4 grid gap-3 md:grid-cols-2" role="radiogroup" aria-label="Built from">
            {SOURCES.map(option => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={form.source === option.value}
                onClick={() => set({ source: option.value })}
                className={`rounded-xl border p-4 text-left transition-colors ${form.source === option.value ? 'border-accent bg-surface-hover' : 'border-line hover:border-line-strong'}`}
              >
                <span className="text-sm font-medium text-fg">{option.label}</span>
                <p className="mt-1 text-xs text-fg-muted">{option.description}</p>
              </button>
            ))}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Recovery rate" unit="percent" htmlFor="cc-recovery">
              <NumberField id="cc-recovery" value={form.recovery_rate} unit="%" onChange={v => v !== null && set({ recovery_rate: v })} min={0} max={100} />
            </Field>
            {form.source === 'flat' ? (
              <Field label="Flat hazard rate" unit="percent per year" htmlFor="cc-hazard">
                <NumberField id="cc-hazard" value={form.flat_hazard_rate ?? null} unit="%" onChange={v => set({ flat_hazard_rate: v ?? undefined })} min={0} />
              </Field>
            ) : null}
          </div>
        </Card>

        {form.source !== 'flat' ? (
          <Card
            title="Par spreads"
            description="One par CDS spread per tenor, in basis points."
            actions={
              <Button size="sm" onClick={() => onChange(f => ({ ...f, points: [...(f.points ?? []), { tenor_number: 7, tenor_time_unit: 'Years', spread: 0.0135 }] }))}>
                + Add tenor
              </Button>
            }
          >
            <table className="w-full text-sm" aria-label="Par spreads">
              <thead>
                <tr className="text-left text-xs text-fg-muted">
                  <th className="pb-2 font-medium">Tenor</th>
                  <th className="pb-2 font-medium">Unit</th>
                  <th className="pb-2 text-right font-medium">Spread (bp)</th>
                  <th className="w-20" />
                </tr>
              </thead>
              <tbody>
                {points.map((point, index) => (
                  <tr key={index} className="border-t border-line-subtle">
                    <td className="py-1.5 pr-2">
                      <NumberField integer min={1} value={point.tenor_number} onChange={v => v !== null && setPoint(index, { tenor_number: v })} aria-label={`Tenor ${index + 1}`} />
                    </td>
                    <td className="py-1.5 pr-2">
                      <select value={point.tenor_time_unit} onChange={e => setPoint(index, { tenor_time_unit: e.target.value as TimeUnit })} className={inputClass} aria-label={`Unit ${index + 1}`}>
                        {TIME_UNITS.map(u => (
                          <option key={u}>{u}</option>
                        ))}
                      </select>
                    </td>
                    <td className="py-1.5 pr-2">
                      <NumberField value={point.spread ?? null} unit="bp" onChange={v => setPoint(index, { spread: v ?? undefined })} aria-label={`Spread ${index + 1} (bp)`} />
                    </td>
                    <td className="py-1.5 text-right">
                      <Button size="sm" variant="ghost" onClick={() => onChange(f => ({ ...f, points: (f.points ?? []).filter((_, i) => i !== index) }))} aria-label={`Remove tenor ${index + 1}`}>
                        Remove
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        ) : null}
      </div>

      <Card title="How it is used" className="h-fit">
        <div className="space-y-2 text-xs text-fg-muted">
          <p>CDS trades and curve sets refer to a credit curve by its ID.</p>
          <p>Par spreads are bootstrapped into hazard rates by the pricing engine on the trade's discount curve.</p>
          <p>A flat hazard rate is useful for quick tests.</p>
        </div>
      </Card>
    </div>
  );
}
