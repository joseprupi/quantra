// The quote sheet of a commodity curve: one row per contract month (month,
// last trade date, today's price or empty), a spreadsheet paste and a month
// generator. Expired months (last trade before the as-of) are greyed: the
// engine never uses them as quotes.
import { useState } from 'react';
import Button from '../../../components/ui/Button';
import NumberField from '../../../components/ui/NumberField';
import { commoditySeriesId } from '../../../lib/api/commodities';
import LinkedPrice from './LinkedPrice';
import { averagePeriodName } from './refusal';
import { monthField, type LinkContext } from './links';
import { compactInputClass, inputClass } from '../../../components/ui/Field';
import { orchestratorPost } from '../../../lib/api/orchestrator';
import { unwrapResult, toApiError } from '../../../lib/api/apiError';
import { Link } from 'react-router-dom';
import {
  applyAverageLinks,
  applyMonthLinks,
  proposeAverageLinks,
  proposeMonthLinks,
  type AverageRow,
  generateMonths,
  generatorRange,
  isExpired,
  isMonth,
  isWeekendDate,
  mergePaste,
  parseQuotePaste,
  type MonthRow,
} from './curveForm';

export interface RowNote {
  tone: 'error' | 'warn' | 'info';
  text: string;
}

/** Holidays of a named calendar between two dates (the engine's calendar, through the API). */
export async function calendarHolidays(calendar: string, start: string, end: string): Promise<Set<string>> {
  const res = unwrapResult(
    await orchestratorPost<{ dates: string[] }>('/v1/calendar/holidays', { calendar, start_date: start, end_date: end, include_weekends: false }),
  );
  return new Set(res.dates);
}

const TONE_ROW = { error: 'bg-error-tint', warn: 'bg-warn-tint', info: 'bg-info-tint' } as const;
const TONE_TEXT = { error: 'text-error', warn: 'text-warn', info: 'text-info' } as const;

export default function QuoteSheet({
  months,
  asOf,
  pricingCalendar,
  holidays,
  onChange,
  notes,
  highlighted,
  links,
  averages,
  onAveragesChange,
}: {
  months: MonthRow[];
  asOf: string;
  pricingCalendar: string;
  holidays: string[];
  onChange: (update: (rows: MonthRow[]) => MonthRow[]) => void;
  /** Messages on rows (by index), e.g. the engine's refusal on a month. */
  notes?: Map<number, RowNote>;
  /** Months to highlight (e.g. the inputs a conflicting quote is determined by). */
  highlighted?: Set<string>;
  /** Series catalogue and the values read by the last build. */
  links: LinkContext;
  /** The average quotes ("Link all prices" proposes their series too). */
  averages: AverageRow[];
  onAveragesChange: (update: (rows: AverageRow[]) => AverageRow[]) => void;
}) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteMessage, setPasteMessage] = useState<string | null>(null);
  const [genOpen, setGenOpen] = useState(false);
  const [gen, setGen] = useState({ first: asOf ? asOf.slice(0, 7) : '', count: 12, n: 3, d: 25 });
  const [genBusy, setGenBusy] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkMessage, setLinkMessage] = useState<string | null>(null);
  const proposals = linkOpen ? proposeMonthLinks(months, asOf, m => commoditySeriesId(links.currency, links.contract, 'FUT', m), links.series.ids) : [];
  const avgProposals = linkOpen ? proposeAverageLinks(averages, period => commoditySeriesId(links.currency, links.contract, 'AVG', period), links.series.ids) : [];
  const toLink = proposals.filter(p => p.exists && !p.linked);
  const avgToLink = avgProposals.filter(p => p.exists && !p.linked);
  const absent = proposals.filter(p => !p.exists).length + avgProposals.filter(p => !p.exists && !p.skipped).length;
  const skipped = avgProposals.filter(p => p.skipped).length;
  const noIds = !commoditySeriesId(links.currency, links.contract, 'FUT', '2000-01');

  const setRow = (i: number, patch: Partial<MonthRow>) => onChange(rows => rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const preview = pasteText.trim() ? parseQuotePaste(pasteText) : null;

  const applyPaste = () => {
    if (!preview) return;
    const res = mergePaste(months, preview.rows);
    onChange(() => res.months);
    const parts = [`${res.updated} month${res.updated === 1 ? '' : 's'} updated`, `${res.added} added`];
    if (preview.skipped.length) parts.push(`${preview.skipped.length} line${preview.skipped.length === 1 ? '' : 's'} skipped`);
    if (res.missingDates.length) parts.push(`last trade date missing for ${res.missingDates.join(', ')}`);
    setPasteMessage(parts.join(', ') + '.');
    setPasteText('');
    setPasteOpen(false);
  };

  const runGenerator = async () => {
    setGenError(null);
    if (!isMonth(gen.first) || !(gen.count > 0)) {
      setGenError('Enter the first month (YYYY-MM) and a count above zero.');
      return;
    }
    setGenBusy(true);
    try {
      const { start, end } = generatorRange(gen.first, gen.count);
      const calHolidays = await calendarHolidays(pricingCalendar, start, end);
      const own = new Set(holidays);
      const isPricingDay = (iso: string) => !isWeekendDate(iso) && !calHolidays.has(iso) && !own.has(iso);
      const rows = generateMonths(gen.first, gen.count, gen.n, gen.d, isPricingDay);
      // Generated months replace rows of the same month (keeping their price) and add the others.
      onChange(existing => {
        const before = new Map(existing.map(r => [r.month, r]));
        const generated = new Set(rows.map(r => r.month));
        const kept = existing.filter(r => !generated.has(r.month));
        const merged = rows.map(r => {
          const old = before.get(r.month);
          return old?.quoteId !== undefined ? { ...r, price: null, quoteId: old.quoteId } : { ...r, price: old?.price ?? null };
        });
        return [...kept, ...merged].sort((a, b) => a.month.localeCompare(b.month));
      });
      setGenOpen(false);
    } catch (err) {
      setGenError(toApiError(err).message);
    } finally {
      setGenBusy(false);
    }
  };

  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => { setPasteOpen(v => !v); setGenOpen(false); setLinkOpen(false); }} data-testid="quote-paste-open">
          Paste from a spreadsheet
        </Button>
        <Button size="sm" onClick={() => { setGenOpen(v => !v); setPasteOpen(false); setLinkOpen(false); }} data-testid="month-generator-open">
          Month generator
        </Button>
        <Button
          size="sm"
          onClick={() => {
            setLinkOpen(v => !v);
            setPasteOpen(false);
            setGenOpen(false);
            setLinkMessage(null);
            links.series.reload();
          }}
          disabled={months.length === 0}
          data-testid="link-all-open"
        >
          Link all prices
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            const last = months[months.length - 1]?.month;
            onChange(rows => [...rows, { month: last && isMonth(last) ? nextMonth(last) : '', last_trade_date: '', price: null }]);
          }}
        >
          + Add month
        </Button>
      </div>

      {pasteOpen ? (
        <div className="mb-4 rounded-lg border border-line bg-surface-sunken p-3" data-testid="quote-paste">
          <p className="mb-2 text-xs text-fg-muted">
            One month per line, tab or comma separated: <code>month, last trade date, price</code>, or two columns <code>month, price</code> /{' '}
            <code>month, last trade date</code>. Months as 2027-01, Jan-27 or Jan 2027; an empty price leaves the month to be built.
          </p>
          <textarea
            value={pasteText}
            onChange={e => setPasteText(e.target.value)}
            rows={6}
            className={`${inputClass} font-mono text-xs`}
            aria-label="Pasted quotes"
            data-testid="quote-paste-text"
            placeholder={'2027-01\t2026-12-21\t60.40\n2027-02\t2027-01-20\t\n2027-03\t2027-02-22\t61.00'}
          />
          {preview ? (
            <p className="mt-2 text-xs text-fg-muted" data-testid="quote-paste-preview">
              {preview.rows.length} month{preview.rows.length === 1 ? '' : 's'} read
              {preview.skipped.length ? `; ${preview.skipped.length} line(s) not understood: ${preview.skipped.map(s => `line ${s.line}`).join(', ')}` : ''}.
            </p>
          ) : null}
          <div className="mt-2 flex gap-2">
            <Button size="sm" variant="primary" onClick={applyPaste} disabled={!preview || preview.rows.length === 0} data-testid="quote-paste-apply">
              Apply
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setPasteOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {genOpen ? (
        <div className="mb-4 rounded-lg border border-line bg-surface-sunken p-3" data-testid="month-generator">
          <p className="mb-2 text-xs text-fg-muted">
            Last trade date = N pricing days before day D of the month before delivery (before the last pricing day preceding D when D is not one), on the pricing calendar plus the contract&rsquo;s own
            holidays. Every date stays editable afterwards.
          </p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <label className="text-xs text-fg-muted">
              First month
              <input value={gen.first} onChange={e => setGen(g => ({ ...g, first: e.target.value }))} placeholder="2027-01" className={inputClass} data-testid="gen-first" />
            </label>
            <label className="text-xs text-fg-muted">
              Count
              <NumberField integer min={1} max={240} value={gen.count} onChange={v => v !== null && setGen(g => ({ ...g, count: v }))} data-testid="gen-count" aria-label="Count" />
            </label>
            <label className="text-xs text-fg-muted">
              N pricing days before
              <NumberField integer min={1} max={60} value={gen.n} onChange={v => v !== null && setGen(g => ({ ...g, n: v }))} aria-label="N pricing days" />
            </label>
            <label className="text-xs text-fg-muted">
              Day D of the prior month
              <NumberField integer min={1} max={31} value={gen.d} onChange={v => v !== null && setGen(g => ({ ...g, d: v }))} aria-label="Day D" />
            </label>
          </div>
          {genError ? <p className="mt-2 text-xs text-error">{genError}</p> : null}
          <div className="mt-2 flex gap-2">
            <Button size="sm" variant="primary" onClick={() => void runGenerator()} disabled={genBusy} data-testid="gen-apply">
              {genBusy ? 'Generating…' : 'Generate'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setGenOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {linkOpen ? (
        <div className="mb-4 rounded-lg border border-line bg-surface-sunken p-3" data-testid="link-all">
          <p className="mb-2 text-xs text-fg-muted">
            Series ids by the naming rule <code>{'<CCY>.COMMOD.<CONTRACT>.FUT.<YYYY-MM>.PRICE'}</code> for the months and{' '}
            <code>{'<CCY>.COMMOD.<CONTRACT>.AVG.<PERIOD>.PRICE'}</code> for the average quotes (PERIOD = month, quarter, half or year), for {links.currency || '?'} / {links.contract || '?'}. Only the
            series that exist are linked; the others stay as they are (create them in the{' '}
            <Link to="/quote-book" className="underline">
              Quote Book
            </Link>
            ). Expired months and custom periods are left out.
          </p>
          {links.series.loading ? (
            <p className="text-xs text-fg-muted">Reading the market-data catalogue…</p>
          ) : proposals.length === 0 && avgProposals.length === 0 ? (
            <p className="text-xs text-fg-muted">No live month or average quote to link.</p>
          ) : noIds ? (
            <p className="text-xs text-warn">Enter a three-letter currency and a contract id (capitals, digits and _) first.</p>
          ) : (
            <div className="max-h-56 overflow-auto">
              <table className="w-full text-xs" aria-label="Proposed links" data-testid="link-all-table">
                <tbody>
                  {proposals.map(p => (
                    <tr key={p.index} className="border-t border-line-subtle" data-testid={`link-proposal-${p.month}`} data-exists={p.exists ? 'yes' : 'no'}>
                      <td className="py-0.5 pr-2 font-mono">{p.month}</td>
                      <td className="py-0.5 pr-2 font-mono text-fg-secondary">{p.quoteId}</td>
                      <td className={`py-0.5 ${p.exists ? 'text-ok' : 'text-warn'}`}>{p.linked ? 'linked' : p.exists ? 'exists' : 'no such series'}</td>
                    </tr>
                  ))}
                  {avgProposals.map(p => (
                    <tr key={`a${p.index}`} className="border-t border-line-subtle" data-testid={`link-proposal-avg-${p.index}`} data-exists={p.exists ? 'yes' : 'no'} data-skipped={p.skipped ? 'yes' : 'no'}>
                      <td className="py-0.5 pr-2">Avg {p.index + 1} {averagePeriodName(averages[p.index])}</td>
                      <td className="py-0.5 pr-2 font-mono text-fg-secondary">{p.quoteId ?? '—'}</td>
                      <td className={`py-0.5 ${p.skipped ? 'text-fg-muted' : p.exists ? 'text-ok' : 'text-warn'}`}>
                        {p.skipped ? `skipped: ${p.skipped}` : p.linked ? 'linked' : p.exists ? 'exists' : 'no such series'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={toLink.length + avgToLink.length === 0}
              onClick={() => {
                if (toLink.length) onChange(rows => applyMonthLinks(rows, toLink));
                if (avgToLink.length) onAveragesChange(rows => applyAverageLinks(rows, avgToLink));
                const parts = [`${toLink.length} month${toLink.length === 1 ? '' : 's'} and ${avgToLink.length} average quote${avgToLink.length === 1 ? '' : 's'} linked`];
                if (absent) parts.push(`${absent} without a series left as they were`);
                if (skipped) parts.push(`${skipped} custom period${skipped === 1 ? '' : 's'} skipped`);
                setLinkMessage(`${parts.join('; ')}.`);
                setLinkOpen(false);
              }}
              data-testid="link-all-apply"
            >
              Link the {toLink.length + avgToLink.length} that exist
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setLinkOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {linkMessage ? (
        <p className="mb-2 text-xs text-fg-muted" data-testid="link-all-result">
          {linkMessage}
        </p>
      ) : null}

      {pasteMessage ? (
        <p className="mb-2 text-xs text-fg-muted" data-testid="quote-paste-result">
          {pasteMessage}
        </p>
      ) : null}

      {months.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line-strong p-4 text-center text-sm text-fg-muted">
          No months yet: paste a quote sheet or use the month generator.
        </p>
      ) : (
        <div className="max-h-[520px] overflow-auto">
          <table className="w-full text-sm" aria-label="Quote sheet" data-testid="quote-sheet">
            <thead className="sticky top-0 bg-surface-raised">
              <tr className="text-left text-xs text-fg-muted">
                <th className="pb-2 font-medium">Month</th>
                <th className="pb-2 font-medium">Last trade date</th>
                <th className="pb-2 text-right font-medium">Price</th>
                <th className="w-16" />
              </tr>
            </thead>
            <tbody>
              {months.map((row, i) => {
                const expired = isExpired(row, asOf);
                const note = notes?.get(i);
                const hi = highlighted?.has(row.month);
                return (
                  <tr
                    key={i}
                    className={`border-t border-line-subtle ${note ? TONE_ROW[note.tone] : hi ? 'bg-info-tint' : ''} ${expired ? 'opacity-50' : ''}`}
                    data-testid={`quote-row-${row.month || i}`}
                    data-expired={expired ? 'yes' : 'no'}
                    data-highlighted={hi ? 'yes' : 'no'}
                  >
                    <td className="py-1 pr-2 align-top">
                      <input value={row.month} onChange={e => setRow(i, { month: e.target.value })} className={`${compactInputClass} font-mono`} aria-label={`Month ${i + 1}`} />
                      {expired ? <span className="text-[10px] text-fg-muted">expired</span> : null}
                    </td>
                    <td className="py-1 pr-2 align-top">
                      <input type="date" value={row.last_trade_date} onChange={e => setRow(i, { last_trade_date: e.target.value })} className={compactInputClass} aria-label={`Last trade date ${row.month || i + 1}`} />
                    </td>
                    <td className="py-1 pr-2 align-top">
                      <LinkedPrice
                        label={`Price ${row.month || i + 1}`}
                        testId={`price-${row.month || i}`}
                        price={row.price}
                        quoteId={row.quoteId}
                        onChange={next => setRow(i, next)}
                        series={links.series.options}
                        seriesKnown={links.series.ids}
                        seriesLoading={links.series.loading}
                        proposedId={isMonth(row.month) ? commoditySeriesId(links.currency, links.contract, 'FUT', row.month) : null}
                        resolved={links.resolved.get(monthField(i))}
                        missing={links.missing.get(monthField(i))}
                        contract={links.contract}
                        placeholder="to build"
                      />
                      {note ? (
                        <p className={`mt-1 text-xs ${TONE_TEXT[note.tone]}`} role="alert">
                          {note.text}
                        </p>
                      ) : null}
                    </td>
                    <td className="py-1 text-right align-top">
                      <Button size="sm" variant="ghost" onClick={() => onChange(rows => rows.filter((_, k) => k !== i))} aria-label={`Remove ${row.month || `row ${i + 1}`}`}>
                        Remove
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}
