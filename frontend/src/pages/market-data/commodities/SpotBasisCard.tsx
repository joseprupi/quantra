// "Priced as basis to another spot price": a spot price whose points are a
// stored base spot price (read on each point's date with its own
// interpolation) plus a basis quoted by date (engine 0.17.0-commodities.4).
// The base is built first in the same engine request; points without a basis
// quote (and without a price) are filled on the basis with this spot's
// interpolation, then the base price is added back.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../../components/ui/Button';
import NumberField from '../../../components/ui/NumberField';
import { Card, Field, compactInputClass, inputClass } from '../../../components/ui/Field';
import * as crud from '../../../lib/api/crud';
import { spotBasisOf, type SpotPriceResponse } from '../../../lib/api/commodities';
import { listAll } from './adapters';
import type { RowNote } from './QuoteSheet';
import { mergeDated, parseDatedPaste, type SpotBasisForm, type SpotPriceForm } from './spotForm';

/** The stored spot prices (for the base picker and the base's name). */
export function useStoredSpotPrices(): { rows: SpotPriceResponse[]; loading: boolean; error: unknown } {
  const [state, setState] = useState<{ rows: SpotPriceResponse[]; loading: boolean; error: unknown }>({ rows: [], loading: true, error: null });
  useEffect(() => {
    let live = true;
    listAll<SpotPriceResponse>(crud.commoditySpotPrices as never)
      .then(rows => live && setState({ rows, loading: false, error: null }))
      .catch(error => live && setState({ rows: [], loading: false, error }));
    return () => {
      live = false;
    };
  }, []);
  return state;
}

/** Spot prices that can be this spot's base: same currency, not itself. */
export function spotBaseCandidates(rows: SpotPriceResponse[], form: Pick<SpotPriceForm, 'id' | 'currency'>): SpotPriceResponse[] {
  const ccy = form.currency.trim().toUpperCase();
  return rows.filter(s => s.id !== form.id && (!ccy || s.currency.toUpperCase() === ccy));
}

const TONE_TEXT = { error: 'text-error', warn: 'text-warn', info: 'text-info' } as const;

export default function SpotBasisCard({
  form,
  onChange,
  spots,
  notes,
  message,
  clashes,
}: {
  form: SpotPriceForm;
  onChange: (update: (b: SpotBasisForm) => SpotBasisForm) => void;
  spots: { rows: SpotPriceResponse[]; loading: boolean; error: unknown };
  /** Refusal messages on basis quote rows (by index). */
  notes: Map<number, RowNote>;
  /** A refusal about the set-up (base). */
  message?: string;
  /** Dates with both a point price and a basis quote. */
  clashes: string[];
}) {
  const b = form.basis;
  const set = (patch: Partial<SpotBasisForm>) => onChange(x => ({ ...x, ...patch }));
  const setQuote = (i: number, patch: Partial<SpotBasisForm['quotes'][number]>) => onChange(x => ({ ...x, quotes: x.quotes.map((q, k) => (k === i ? { ...q, ...patch } : q)) }));
  const candidates = spotBaseCandidates(spots.rows, form);
  const base = spots.rows.find(s => s.id === b.baseSpotId);
  const pointDates = form.points.map(p => p.date).filter(Boolean);
  const quoted = new Set(b.quotes.map(q => q.date));
  const open = form.points.filter(p => p.date && p.price === null && !quoted.has(p.date)).map(p => p.date);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const paste = pasteText.trim() ? parseDatedPaste(pasteText) : null;

  return (
    <Card
      title="Basis"
      description="Price this spot as another stored spot price (its base) plus a basis quoted by date."
      actions={
        <label className="flex items-center gap-2 text-sm text-fg-secondary">
          <input type="checkbox" checked={b.enabled} onChange={e => set({ enabled: e.target.checked })} data-testid="spot-basis-toggle" />
          Priced as basis to another spot price
        </label>
      }
    >
      {!b.enabled ? (
        <p className="text-xs text-fg-muted">A plain spot price: its points are typed or built from its own quotes.</p>
      ) : (
        <div className="space-y-4" data-testid="spot-basis-card">
          {message ? (
            <div role="alert" className="rounded-lg border border-error-line bg-error-tint px-3 py-2 text-sm text-error" data-testid="spot-basis-message">
              {message}
            </div>
          ) : null}
          <Field
            label="Base spot price"
            htmlFor="sp-base"
            required
            hint={
              spots.loading
                ? 'Loading the stored spot prices…'
                : candidates.length === 0
                  ? `No other stored ${form.currency || ''} spot price: save the base first.`
                  : `Stored ${form.currency || ''} spot prices; the base is read on each point's date with its own interpolation, built first in the same request.`
            }
          >
            <div className="flex items-center gap-2">
              <select id="sp-base" value={b.baseSpotId} onChange={e => set({ baseSpotId: e.target.value })} className={inputClass} data-testid="spot-basis-base">
                <option value="">Choose the base spot price…</option>
                {b.baseSpotId && !candidates.some(c => c.id === b.baseSpotId) ? <option value={b.baseSpotId}>{base ? `${base.name} (other currency)` : 'A spot price that is not available'}</option> : null}
                {candidates.map(c => (
                  <option key={c.id} value={c.id}>
                    {c.name} · {c.as_of_date}
                    {spotBasisOf(c) ? ' · itself a basis' : ''}
                  </option>
                ))}
              </select>
              {base ? (
                <Link to={`/commodity-spot-prices/${base.id}`} className="whitespace-nowrap text-xs text-accent hover:underline" data-testid="spot-basis-base-link">
                  Open
                </Link>
              ) : null}
            </div>
          </Field>
          {base && base.as_of_date !== form.as_of_date ? (
            <p className="text-xs text-warn" data-testid="spot-basis-asof-warning">
              The base is dated {base.as_of_date}; this spot is dated {form.as_of_date}. The base&apos;s points are read as they are stored.
            </p>
          ) : null}

          <div>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-fg">Basis quotes</span>
              <span className="text-xs text-fg-muted" data-testid="spot-basis-sign-note">
                basis = this − base, on the date of one of this spot&apos;s points.
              </span>
            </div>
            <div className="mb-2 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => onChange(x => ({ ...x, quotes: [...x.quotes, { date: open[0] ?? pointDates[0] ?? '', value: null }] }))} data-testid="spot-basis-add-quote">
                + Add basis quote
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPasteOpen(v => !v)} data-testid="spot-basis-paste-open">
                Paste from a spreadsheet
              </Button>
            </div>
            {pasteOpen ? (
              <div className="mb-3 rounded-lg border border-line bg-surface-sunken p-3">
                <p className="mb-2 text-xs text-fg-muted">
                  One <code>date, basis</code> per line (tab or comma separated); a date already quoted is replaced.
                </p>
                <textarea value={pasteText} onChange={e => setPasteText(e.target.value)} rows={4} className={`${inputClass} font-mono text-xs`} aria-label="Pasted spot basis quotes" data-testid="spot-basis-paste-text" />
                {paste ? <p className="mt-1 text-xs text-fg-muted">{paste.rows.length} read{paste.skipped.length ? `; lines not understood: ${paste.skipped.join(', ')}` : ''}.</p> : null}
                <Button
                  size="sm"
                  variant="primary"
                  className="mt-2"
                  disabled={!paste || paste.rows.length === 0}
                  data-testid="spot-basis-paste-apply"
                  onClick={() => {
                    onChange(x => ({ ...x, quotes: mergeDated(x.quotes, paste!.rows.map(r => ({ date: r.date, value: r.value }))) }));
                    setPasteText('');
                    setPasteOpen(false);
                  }}
                >
                  Apply
                </Button>
              </div>
            ) : null}
            {b.quotes.length === 0 ? (
              <p className="text-xs text-fg-muted">No basis quotes yet. Points without one (and without a price) are filled on the basis with the interpolation, or solved by average quotes.</p>
            ) : (
              <table className="w-full text-sm" aria-label="Spot basis quotes">
                <thead>
                  <tr className="text-left text-xs text-fg-muted">
                    <th className="pb-2 font-medium">#</th>
                    <th className="pb-2 font-medium">Date</th>
                    <th className="pb-2 text-right font-medium">Basis</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {b.quotes.map((q, i) => {
                    const note = notes.get(i);
                    const clash = clashes.includes(q.date);
                    const offPoint = !!q.date && !pointDates.includes(q.date);
                    return (
                      <QuoteRow key={i} note={note}>
                        <tr className={`border-t border-line-subtle ${note ? 'bg-error-tint' : ''}`} data-testid={`spot-basis-quote-${i}`}>
                          <td className="py-1 pr-2 font-mono text-xs text-fg-muted">{i + 1}</td>
                          <td className="py-1 pr-2">
                            <select value={q.date} onChange={e => setQuote(i, { date: e.target.value })} className={`${compactInputClass} font-mono`} aria-label={`Basis date ${i + 1}`} data-testid={`spot-basis-date-${i}`}>
                              {!q.date || offPoint ? <option value={q.date}>{q.date || 'Choose a point…'}</option> : null}
                              {pointDates.map(d => (
                                <option key={d} value={d}>
                                  {d}
                                </option>
                              ))}
                            </select>
                            {clash ? (
                              <p className="mt-0.5 text-[11px] text-warn" data-testid={`spot-basis-clash-${i}`}>
                                The {q.date} point also has a price: keep one of them.
                              </p>
                            ) : null}
                            {offPoint ? <p className="mt-0.5 text-[11px] text-warn">Not one of the points: add a point on {q.date} or choose another date.</p> : null}
                          </td>
                          <td className="py-1 pr-2">
                            <NumberField size="sm" value={q.value} onChange={v => setQuote(i, { value: v })} aria-label={`Basis value ${i + 1}`} data-testid={`spot-basis-value-${i}`} />
                          </td>
                          <td className="py-1 text-right">
                            <Button size="sm" variant="ghost" onClick={() => onChange(x => ({ ...x, quotes: x.quotes.filter((_, k) => k !== i) }))} aria-label={`Remove basis quote ${i + 1}`}>
                              Remove
                            </Button>
                          </td>
                        </tr>
                      </QuoteRow>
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

function QuoteRow({ note, children }: { note?: RowNote; children: React.ReactNode }) {
  return (
    <>
      {children}
      {note ? (
        <tr>
          <td colSpan={4} className={`pb-2 text-xs ${TONE_TEXT[note.tone]}`} role="alert" data-testid="spot-basis-quote-note">
            {note.text}
          </td>
        </tr>
      ) : null}
    </>
  );
}
