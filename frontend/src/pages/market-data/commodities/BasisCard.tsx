// "Priced as basis to another contract": a commodity curve whose months are a
// stored base contract's price plus a quoted basis (engine 0.17
// commodities.3). The base is built first in the same engine request; months
// without a basis quote are filled on the basis (price − base price) with the
// curve's interpolation, then the base price is added back.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../../components/ui/Button';
import NumberField from '../../../components/ui/NumberField';
import { Card, Field, compactInputClass, inputClass } from '../../../components/ui/Field';
import * as crud from '../../../lib/api/crud';
import { basisOf, type CommodityCurveResponse } from '../../../lib/api/commodities';
import { listAll } from './adapters';
import { isExpired, isMonth, parseQuotePaste, type BasisForm, type CommodityCurveForm } from './curveForm';
import type { RowNote } from './QuoteSheet';
import { monthName } from './refusal';

/** The stored commodity curves (for the base picker and the base's name). */
export function useStoredCommodityCurves(): { rows: CommodityCurveResponse[]; loading: boolean; error: unknown } {
  const [state, setState] = useState<{ rows: CommodityCurveResponse[]; loading: boolean; error: unknown }>({ rows: [], loading: true, error: null });
  useEffect(() => {
    let live = true;
    listAll<CommodityCurveResponse>(crud.commodityCurves as never)
      .then(rows => live && setState({ rows, loading: false, error: null }))
      .catch(error => live && setState({ rows: [], loading: false, error }));
    return () => {
      live = false;
    };
  }, []);
  return state;
}

/** Curves that can be this curve's base: same currency, not itself. */
export function baseCandidates(rows: CommodityCurveResponse[], form: Pick<CommodityCurveForm, 'id' | 'currency'>): CommodityCurveResponse[] {
  const ccy = form.currency.trim().toUpperCase();
  return rows.filter(c => c.id !== form.id && (!ccy || c.currency.toUpperCase() === ccy));
}

const TONE_TEXT = { error: 'text-error', warn: 'text-warn', info: 'text-info' } as const;

export default function BasisCard({
  form,
  onChange,
  curves,
  notes,
  message,
  clashes,
}: {
  form: CommodityCurveForm;
  onChange: (update: (b: BasisForm) => BasisForm) => void;
  curves: { rows: CommodityCurveResponse[]; loading: boolean; error: unknown };
  /** Refusal messages on basis quote rows (by index). */
  notes: Map<number, RowNote>;
  /** A refusal about the set-up (base, mode). */
  message?: string;
  /** Months with both a price and a basis quote. */
  clashes: string[];
}) {
  const b = form.basis;
  const set = (patch: Partial<BasisForm>) => onChange(x => ({ ...x, ...patch }));
  const setQuote = (i: number, patch: Partial<BasisForm['quotes'][number]>) => onChange(x => ({ ...x, quotes: x.quotes.map((q, k) => (k === i ? { ...q, ...patch } : q)) }));
  const candidates = baseCandidates(curves.rows, form);
  const base = curves.rows.find(c => c.id === b.baseCurveId);
  const liveMonths = form.months.filter(m => isMonth(m.month) && !isExpired(m, form.as_of_date)).map(m => m.month);
  const quoted = new Set(b.quotes.map(q => q.month));
  const unpriced = form.months.filter(m => isMonth(m.month) && !isExpired(m, form.as_of_date) && m.price === null && m.quoteId === undefined && !quoted.has(m.month)).map(m => m.month);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const paste = pasteText.trim() ? parseQuotePaste(pasteText) : null;
  const pasteRows = paste ? paste.rows.filter(r => typeof r.price === 'number') : [];

  return (
    <Card
      title="Basis"
      description="Price this contract as another stored contract (its base) plus a quoted basis."
      actions={
        <label className="flex items-center gap-2 text-sm text-fg-secondary">
          <input type="checkbox" checked={b.enabled} onChange={e => set({ enabled: e.target.checked })} data-testid="basis-toggle" />
          Priced as basis to another contract
        </label>
      }
    >
      {!b.enabled ? (
        <p className="text-xs text-fg-muted">A plain futures contract: its months are built from its own quotes.</p>
      ) : (
        <div className="space-y-4" data-testid="basis-card">
          {message ? (
            <div role="alert" className="rounded-lg border border-error-line bg-error-tint px-3 py-2 text-sm text-error" data-testid="basis-message">
              {message}
            </div>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-3">
            <Field
              label="Base contract"
              htmlFor="cb-base"
              required
              className="sm:col-span-3"
              hint={
                curves.loading
                  ? 'Loading the stored curves…'
                  : candidates.length === 0
                    ? `No other stored ${form.currency || ''} commodity curve: save the base first.`
                    : `Stored ${form.currency || ''} curves; the base is built from its own quotes in the same request.`
              }
            >
              <div className="flex items-center gap-2">
                <select id="cb-base" value={b.baseCurveId} onChange={e => set({ baseCurveId: e.target.value })} className={inputClass} data-testid="basis-base">
                  <option value="">Choose the base contract…</option>
                  {b.baseCurveId && !candidates.some(c => c.id === b.baseCurveId) ? <option value={b.baseCurveId}>{base ? `${base.name} (other currency)` : 'A curve that is not available'}</option> : null}
                  {candidates.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {c.contract.id} · {c.as_of_date}
                      {basisOf(c as { basis?: unknown }) ? ' · itself a basis' : ''}
                    </option>
                  ))}
                </select>
                {base ? (
                  <Link to={`/commodity-curves/${base.id}`} className="whitespace-nowrap text-xs text-accent hover:underline" data-testid="basis-base-link">
                    Open
                  </Link>
                ) : null}
              </div>
            </Field>
            {base && base.as_of_date !== form.as_of_date ? (
              <p className="text-xs text-warn sm:col-span-3" data-testid="basis-asof-warning">
                The base is dated {base.as_of_date}; this curve is dated {form.as_of_date}. The base's quotes are read as they are stored.
              </p>
            ) : null}
            <Field label="Base price" htmlFor="cb-mode" hint={b.mode === 'SameMonth' ? 'The base month’s price (its fixing when expired).' : 'The base averaged over the pricing days of the calendar month.'}>
              <select id="cb-mode" value={b.mode} onChange={e => set({ mode: e.target.value as BasisForm['mode'] })} className={inputClass} data-testid="basis-mode">
                <option value="SameMonth">Same month</option>
                <option value="MonthAverage">Month average</option>
              </select>
            </Field>
            {b.mode === 'SameMonth' ? (
              <Field label="Month offset" htmlFor="cb-offset" hint="0 = the same delivery month; 1 = the base month before.">
                <NumberField id="cb-offset" integer min={0} value={b.offset} onChange={v => v !== null && set({ offset: v })} data-testid="basis-offset" />
              </Field>
            ) : (
              <>
                <Field label="Base nearby" htmlFor="cb-nearby" hint="1 = the base's front month on each pricing day.">
                  <NumberField id="cb-nearby" integer min={1} value={b.nearby} onChange={v => v !== null && set({ nearby: v })} data-testid="basis-nearby" />
                </Field>
                <Field label="Base roll days" htmlFor="cb-roll" hint="Pricing days before expiry to roll.">
                  <NumberField id="cb-roll" integer min={0} value={b.rollDays} onChange={v => v !== null && set({ rollDays: v })} data-testid="basis-roll" />
                </Field>
              </>
            )}
          </div>

          <div>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-fg">Basis quotes</span>
              <span className="text-xs text-fg-muted" data-testid="basis-sign-note">
                basis = this − base. A basis quoted as base − this is entered negated.
              </span>
            </div>
            <div className="mb-2 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => onChange(x => ({ ...x, quotes: [...x.quotes, { month: unpriced[0] ?? liveMonths[0] ?? '', value: null }] }))} data-testid="basis-add-quote">
                + Add basis quote
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPasteOpen(v => !v)} data-testid="basis-paste-open">
                Paste from a spreadsheet
              </Button>
            </div>
            {pasteOpen ? (
              <div className="mb-3 rounded-lg border border-line bg-surface-sunken p-3">
                <p className="mb-2 text-xs text-fg-muted">
                  One <code>month, basis</code> per line (tab or comma separated); a month already quoted is replaced.
                </p>
                <textarea value={pasteText} onChange={e => setPasteText(e.target.value)} rows={4} className={`${inputClass} font-mono text-xs`} aria-label="Pasted basis quotes" data-testid="basis-paste-text" />
                {paste ? <p className="mt-1 text-xs text-fg-muted">{pasteRows.length} read{paste.skipped.length ? `; lines not understood: ${paste.skipped.map(s => s.line).join(', ')}` : ''}.</p> : null}
                <Button
                  size="sm"
                  variant="primary"
                  className="mt-2"
                  disabled={pasteRows.length === 0}
                  data-testid="basis-paste-apply"
                  onClick={() => {
                    onChange(x => {
                      const byMonth = new Map(x.quotes.map(q => [q.month, q]));
                      for (const r of pasteRows) byMonth.set(r.month, { month: r.month, value: r.price as number });
                      return { ...x, quotes: [...byMonth.values()].sort((p, q) => p.month.localeCompare(q.month)) };
                    });
                    setPasteText('');
                    setPasteOpen(false);
                  }}
                >
                  Apply
                </Button>
              </div>
            ) : null}
            {b.quotes.length === 0 ? (
              <p className="text-xs text-fg-muted">No basis quotes yet. Months without one (and without a price) are filled on the basis with the interpolation.</p>
            ) : (
              <table className="w-full text-sm" aria-label="Basis quotes">
                <thead>
                  <tr className="text-left text-xs text-fg-muted">
                    <th className="pb-2 font-medium">#</th>
                    <th className="pb-2 font-medium">Month</th>
                    <th className="pb-2 text-right font-medium">Basis</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {b.quotes.map((q, i) => {
                    const note = notes.get(i);
                    const clash = clashes.includes(q.month);
                    return (
                      <FragmentRow key={i} note={note}>
                        <tr className={`border-t border-line-subtle ${note ? 'bg-error-tint' : ''}`} data-testid={`basis-quote-${i}`}>
                          <td className="py-1 pr-2 font-mono text-xs text-fg-muted">{i + 1}</td>
                          <td className="py-1 pr-2">
                            <select value={q.month} onChange={e => setQuote(i, { month: e.target.value })} className={`${compactInputClass} font-mono`} aria-label={`Basis month ${i + 1}`} data-testid={`basis-month-${i}`}>
                              {!q.month || !form.months.some(m => m.month === q.month) ? <option value={q.month}>{q.month || 'Choose…'}</option> : null}
                              {form.months.map(m => (
                                <option key={m.month} value={m.month} disabled={isExpired(m, form.as_of_date)}>
                                  {m.month}
                                  {isExpired(m, form.as_of_date) ? ' (expired)' : ''}
                                </option>
                              ))}
                            </select>
                            {clash ? (
                              <p className="mt-0.5 text-[11px] text-warn" data-testid={`basis-clash-${i}`}>
                                {monthName(q.month)} also has a futures price: keep one of them.
                              </p>
                            ) : null}
                          </td>
                          <td className="py-1 pr-2">
                            <NumberField size="sm" value={q.value} onChange={v => setQuote(i, { value: v })} aria-label={`Basis value ${i + 1}`} data-testid={`basis-value-${i}`} />
                          </td>
                          <td className="py-1 text-right">
                            <Button size="sm" variant="ghost" onClick={() => onChange(x => ({ ...x, quotes: x.quotes.filter((_, k) => k !== i) }))} aria-label={`Remove basis quote ${i + 1}`}>
                              Remove
                            </Button>
                          </td>
                        </tr>
                      </FragmentRow>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

function FragmentRow({ note, children }: { note?: RowNote; children: React.ReactNode }) {
  return (
    <>
      {children}
      {note ? (
        <tr>
          <td colSpan={4} className={`pb-2 text-xs ${TONE_TEXT[note.tone]}`} role="alert" data-testid="basis-quote-note">
            {note.text}
          </td>
        </tr>
      ) : null}
    </>
  );
}
