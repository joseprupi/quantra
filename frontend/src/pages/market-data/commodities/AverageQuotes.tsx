// Average-price quotes of a commodity curve: the fixed price of an average
// swap over a month, a quarter, a year or custom dates, settled once or
// monthly. Payment terms, the quantity basis and the discount curve appear
// only when the quote has several periods (the discount factor cancels in a
// one-period quote).
import Button from '../../../components/ui/Button';
import NumberField from '../../../components/ui/NumberField';
import { compactInputClass } from '../../../components/ui/Field';
import { commoditySeriesId, type ReportAverageQuote } from '../../../lib/api/commodities';
import type { Curve } from '../../../lib/types';
import { BUSINESS_DAY_CONVENTIONS, calendarOptions } from './conventions';
import { addMonths, averageSeriesPeriod, blankAverage, isLinked, isMonth, isVersusBase, needsPaymentTerms, periodCount, type AverageRow, type PeriodKind, type Settlement } from './curveForm';
import RateCurvePicker from './RateCurvePicker';
import { averagePeriodName } from './refusal';
import LinkedPrice from './LinkedPrice';
import { averageField, type LinkContext } from './links';

export interface AverageRowState {
  /** The engine's status of the quote in the last build. */
  report?: ReportAverageQuote;
  /** The engine refused the build because of this quote. */
  conflict?: { message: string; lead?: string; implied?: number; quoted?: number; gap?: number };
  /** Another refusal about this row (the plain lead line). */
  message?: string;
  /** The engine's own sentence, shown small under the lead. */
  engineMessage?: string;
  /** This quote is one the conflicting quote is determined by. */
  highlighted?: boolean;
}

const KIND_LABEL: Record<PeriodKind, string> = { month: 'Month', quarter: 'Quarter', year: 'Year', custom: 'Custom dates' };

/** Snap a start month to the period kind (a quarter starts in Jan/Apr/Jul/Oct). */
function snap(kind: PeriodKind, month: string): string {
  if (!isMonth(month)) return month;
  if (kind === 'quarter') {
    const m = Number(month.slice(5));
    return `${month.slice(0, 4)}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}`;
  }
  return month;
}

const fmt = (v: number | undefined) => (v === undefined ? '—' : v.toFixed(6).replace(/0+$/, '').replace(/\.$/, ''));

export default function AverageQuotes({
  rows,
  onChange,
  states,
  currency,
  curves,
  asOf,
  onSetPrice,
  links,
  spot = false,
  basis = null,
}: {
  rows: AverageRow[];
  onChange: (update: (rows: AverageRow[]) => AverageRow[]) => void;
  states: Map<number, AverageRowState>;
  currency: string;
  curves: Curve[];
  asOf: string;
  /** "Set to implied value". */
  onSetPrice: (index: number, price: number) => void;
  /** Series catalogue and values read (curves); absent = typed prices only (spot prices). */
  links?: LinkContext;
  /** A spot price's quotes: the spot has no months, so no nearby / roll days. */
  spot?: boolean;
  /**
   * The curve is a basis build (engine 0.17.0-commodities.4): each quote may
   * be a spread to the base ("versus base"); on a contract the base side
   * takes its own nearby / roll. Null = no basis, no toggle.
   */
  basis?: { baseName?: string } | null;
}) {
  const setRow = (i: number, patch: Partial<AverageRow>) => onChange(all => all.map((r, k) => (k === i ? { ...r, ...patch, explicitPeriods: patch.kind || patch.startMonth || patch.startDate || patch.endDate || patch.settle ? null : r.explicitPeriods } : r)));
  const remove = (i: number) => onChange(all => all.filter((_, k) => k !== i));

  return (
    <div>
      <div className="mb-3 flex gap-2">
        <Button
          size="sm"
          onClick={() => onChange(all => [...all, blankAverage(asOf && isMonth(asOf.slice(0, 7)) ? addMonths(asOf.slice(0, 7), 2) : '')])}
          data-testid="add-average-quote"
        >
          + Add average quote
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-fg-muted">No average quotes. Add one for a month, a quarter or a year average.</p>
      ) : (
        <div className="space-y-3">
          {rows.map((row, i) => {
            const st = states.get(i);
            const several = needsPaymentTerms(row);
            const tone = st?.conflict || st?.message ? 'border-error-line bg-error-tint' : st?.highlighted ? 'border-info-line bg-info-tint' : 'border-line bg-surface-sunken';
            return (
              <div key={i} className={`rounded-lg border p-3 ${tone}`} data-testid={`average-row-${i}`} data-highlighted={st?.highlighted ? 'yes' : 'no'} data-status={st?.report?.status ?? ''}>
                <p className="mb-2 text-xs font-semibold text-fg" data-testid={`average-title-${i}`}>
                  <span className="mr-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded bg-surface-hover px-1 font-mono text-[11px] text-fg-secondary">{i + 1}</span>
                  {averagePeriodName(row)}
                  {st?.highlighted ? <span className="ml-2 font-normal text-info">one of the quotes it disagrees with</span> : null}
                </p>
                <div className="grid grid-cols-2 gap-2 md:grid-cols-8">
                  <label className="text-[11px] text-fg-muted">
                    Period
                    <select
                      value={row.kind}
                      onChange={e => {
                        const kind = e.target.value as PeriodKind;
                        setRow(i, { kind, startMonth: snap(kind, row.startMonth), settle: kind === 'month' ? 'once' : row.settle });
                      }}
                      className={compactInputClass}
                      aria-label={`Period kind ${i + 1}`}
                    >
                      {(Object.keys(KIND_LABEL) as PeriodKind[]).map(k => (
                        <option key={k} value={k}>
                          {KIND_LABEL[k]}
                        </option>
                      ))}
                    </select>
                  </label>
                  {row.kind === 'custom' ? (
                    <>
                      <label className="text-[11px] text-fg-muted">
                        Start
                        <input type="date" value={row.startDate} onChange={e => setRow(i, { startDate: e.target.value })} className={compactInputClass} aria-label={`Start ${i + 1}`} />
                      </label>
                      <label className="text-[11px] text-fg-muted">
                        End
                        <input type="date" value={row.endDate} onChange={e => setRow(i, { endDate: e.target.value })} className={compactInputClass} aria-label={`End ${i + 1}`} />
                      </label>
                    </>
                  ) : (
                    <label className="text-[11px] text-fg-muted md:col-span-2">
                      {row.kind === 'month' ? 'Month' : 'First month'}
                      <input
                        type="month"
                        value={row.startMonth}
                        onChange={e => setRow(i, { startMonth: snap(row.kind, e.target.value) })}
                        className={compactInputClass}
                        aria-label={`Period start ${i + 1}`}
                        data-testid={`average-month-${i}`}
                      />
                    </label>
                  )}
                  <label className="text-[11px] text-fg-muted">
                    Settled
                    <select
                      value={row.settle}
                      disabled={row.kind === 'month'}
                      onChange={e => setRow(i, { settle: e.target.value as Settlement })}
                      className={compactInputClass}
                      aria-label={`Settlement ${i + 1}`}
                    >
                      <option value="once">once</option>
                      <option value="monthly">monthly</option>
                    </select>
                  </label>
                  {links ? (
                    <div className={`text-[11px] text-fg-muted ${isLinked(row) ? 'order-last col-span-2 md:col-span-8' : 'md:col-span-2'}`} data-testid={`average-price-cell-${i}`}>
                      {isLinked(row) ? 'Price (linked series)' : 'Price'}
                      <LinkedPrice
                        label={`Average price ${i + 1}`}
                        testId={`average-price-${i}`}
                        price={row.price}
                        quoteId={row.quoteId}
                        onChange={next => setRow(i, next)}
                        series={links.series.options}
                        seriesKnown={links.series.ids}
                        seriesLoading={links.series.loading}
                        proposedId={(() => {
                          const period = averageSeriesPeriod(row);
                          return period ? commoditySeriesId(links.currency, links.contract, 'AVG', period) : null;
                        })()}
                        resolved={links.resolved.get(averageField(i))}
                        missing={links.missing.get(averageField(i))}
                        contract={links.contract}
                      />
                    </div>
                  ) : (
                    <label className="text-[11px] text-fg-muted md:col-span-2">
                      Price
                      <NumberField size="sm" value={row.price} onChange={v => setRow(i, { price: v })} aria-label={`Average price ${i + 1}`} data-testid={`average-price-${i}`} />
                    </label>
                  )}
                  {spot ? null : (
                    <>
                      <label className="text-[11px] text-fg-muted">
                        Nearby
                        <NumberField size="sm" integer min={1} value={row.nearby} onChange={v => v !== null && setRow(i, { nearby: v })} aria-label={`Nearby ${i + 1}`} />
                      </label>
                      <label className="text-[11px] text-fg-muted">
                        Roll days
                        <NumberField size="sm" integer min={0} value={row.rollDays} onChange={v => v !== null && setRow(i, { rollDays: v })} aria-label={`Roll days ${i + 1}`} />
                      </label>
                    </>
                  )}
                </div>
                {basis || isVersusBase(row) ? (
                  <div className={`mt-2 flex flex-wrap items-end gap-3 rounded-md border px-2 py-1.5 ${!basis ? 'border-warn-line' : 'border-line-subtle'}`} data-testid={`average-versus-base-${i}`}>
                    <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary">
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5"
                        checked={isVersusBase(row)}
                        onChange={e => setRow(i, { versusBase: e.target.checked, baseNearby: row.baseNearby ?? row.nearby, baseRollDays: row.baseRollDays ?? row.rollDays })}
                        aria-label={`Versus base ${i + 1}`}
                        data-testid={`average-versus-base-toggle-${i}`}
                      />
                      Versus base (a spread quote)
                    </label>
                    {isVersusBase(row) && !spot && basis ? (
                      <>
                        <label className="text-[11px] text-fg-muted">
                          Base nearby
                          <NumberField size="sm" integer min={1} value={row.baseNearby ?? 1} onChange={v => v !== null && setRow(i, { baseNearby: v })} aria-label={`Base nearby ${i + 1}`} data-testid={`average-base-nearby-${i}`} />
                        </label>
                        <label className="text-[11px] text-fg-muted">
                          Base roll days
                          <NumberField size="sm" integer min={0} value={row.baseRollDays ?? 0} onChange={v => v !== null && setRow(i, { baseRollDays: v })} aria-label={`Base roll days ${i + 1}`} data-testid={`average-base-roll-${i}`} />
                        </label>
                      </>
                    ) : null}
                    <span className="text-[11px] text-fg-muted">
                      {!basis
                        ? 'This curve has no base: price it as a basis, or untick.'
                        : isVersusBase(row)
                          ? `Price = this average − the average of ${basis.baseName ?? 'the base'} over the same periods${spot ? '' : ' (read with the base nearby and roll)'}.`
                          : 'Ticked, the price is a spread: this average minus the base’s.'}
                    </span>
                  </div>
                ) : null}
                {row.explicitPeriods?.length ? (
                  <p className="mt-1 text-[11px] text-fg-muted">An explicit list of {row.explicitPeriods.length} periods; editing the period replaces it.</p>
                ) : null}
                {several ? (
                  <div className="mt-2 grid grid-cols-2 gap-2 border-t border-line-subtle pt-2 md:grid-cols-5" data-testid={`average-payment-${i}`}>
                    <label className="text-[11px] text-fg-muted">
                      Quantity basis
                      <select value={row.quantityBasis} onChange={e => setRow(i, { quantityBasis: e.target.value as AverageRow['quantityBasis'] })} className={compactInputClass} aria-label={`Quantity basis ${i + 1}`}>
                        <option value="PerPeriod">per period</option>
                        <option value="PerPricingDay">per pricing day</option>
                      </select>
                    </label>
                    <label className="text-[11px] text-fg-muted">
                      Payment calendar
                      <select value={row.paymentCalendar} onChange={e => setRow(i, { paymentCalendar: e.target.value })} className={compactInputClass} aria-label={`Payment calendar ${i + 1}`}>
                        {calendarOptions(row.paymentCalendar).map(c => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </label>
                    <label className="text-[11px] text-fg-muted">
                      Payment lag (days)
                      <NumberField size="sm" integer min={0} value={row.paymentLag} onChange={v => v !== null && setRow(i, { paymentLag: v })} aria-label={`Payment lag ${i + 1}`} />
                    </label>
                    <label className="text-[11px] text-fg-muted">
                      Convention
                      <select value={row.paymentConvention} onChange={e => setRow(i, { paymentConvention: e.target.value })} className={compactInputClass} aria-label={`Payment convention ${i + 1}`}>
                        {BUSINESS_DAY_CONVENTIONS.map(c => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </label>
                    <label className="text-[11px] text-fg-muted">
                      Discount curve
                      <RateCurvePicker compact value={row.discountCurveId} onChange={id => setRow(i, { discountCurveId: id })} curves={curves} currency={currency} ariaLabel={`Discount curve ${i + 1}`} />
                    </label>
                  </div>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="text-fg-muted">
                    {periodCount(row)} period{periodCount(row) === 1 ? '' : 's'}
                    {st?.report ? (
                      <>
                        {' · '}repriced <span className="font-mono">{fmt(st.report.repriced)}</span>
                        {' · '}difference <span className="font-mono">{st.report.difference === 0 ? '0' : st.report.difference.toExponential(2)}</span>
                        {st.report.status === 'Redundant' ? (
                          <span className="ml-2 rounded border border-warn-line px-1.5 py-0.5 text-warn" data-testid={`average-redundant-${i}`} title="The other quotes already determine this one and it agrees with them: it adds no information.">
                            redundant
                          </span>
                        ) : null}
                      </>
                    ) : null}
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => remove(i)} aria-label={`Remove average quote ${i + 1}`}>
                    Remove
                  </Button>
                </div>
                {st?.conflict ? (
                  <div className="mt-2 rounded-md border border-error-line p-2 text-xs text-error" role="alert" data-testid={`average-conflict-${i}`}>
                    <p className="font-medium" data-testid={`average-conflict-lead-${i}`}>
                      {st.conflict.lead ?? st.conflict.message}
                    </p>
                    <p className="mt-1 font-mono">
                      implied {fmt(st.conflict.implied)} · quoted {fmt(st.conflict.quoted)} · gap {fmt(st.conflict.gap)}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {st.conflict.implied !== undefined ? (
                        <Button size="sm" variant="primary" onClick={() => onSetPrice(i, st.conflict!.implied!)} data-testid={`set-implied-${i}`}>
                          {isLinked(row) ? 'Replace the link with the implied value' : 'Set to implied value'}
                        </Button>
                      ) : null}
                      <Button size="sm" onClick={() => remove(i)} data-testid={`remove-conflicting-${i}`}>
                        Remove this quote
                      </Button>
                    </div>
                    {st.conflict.lead ? <p className="mt-2 text-[11px] text-fg-muted">Engine message: {st.conflict.message}</p> : null}
                  </div>
                ) : st?.message ? (
                  <div className="mt-2 text-xs" role="alert" data-testid={`average-message-${i}`}>
                    <p className="text-error">{st.message}</p>
                    {st.engineMessage ? <p className="mt-1 text-[11px] text-fg-muted">Engine message: {st.engineMessage}</p> : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
