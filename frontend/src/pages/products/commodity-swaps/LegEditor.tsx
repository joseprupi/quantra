// One leg of a commodity swap: direction (the other leg follows), the price
// (fixed, futures average or spot average), periods, quantity and payments.
// The leg's market references (commodity curve or spot price, discount
// curve) are in the trade page's pricing context: `LegMarketFields`.
import NumberField from '../../../components/ui/NumberField';
import Button from '../../../components/ui/Button';
import { Field, compactInputClass, inputClass } from '../../../components/ui/Field';
import DatedSelect from '../../../components/products/frame/DatedSelect';
import type { CommodityCurveResponse, SpotPriceResponse } from '../../../lib/api/commodities';
import { PERIOD_FREQUENCIES, basisLabel, spotBasisOf, type FuturesObservation } from '../../../lib/api/commodities';
import type { Curve } from '../../../lib/types';
import { BUSINESS_DAY_CONVENTIONS, calendarOptions } from '../../market-data/commodities/conventions';
import RateCurvePicker from '../../market-data/commodities/RateCurvePicker';
import { legPeriodCount, resize, type LegForm, type PriceKind } from './swapForm';

const KIND_LABEL: Record<PriceKind, string> = { fixed: 'Fixed price', futures: 'Futures average', spot: 'Spot average' };

const OBSERVATION_LABEL: Record<FuturesObservation, string> = { DailyAverage: 'Daily average', OnePricePerPeriod: 'One price per period' };

/** A refusal shown on this leg (the lead line; the engine's sentence underneath). */
export interface LegNote {
  lead: string;
  engineMessage?: string;
  /** The part of the leg it is about (periods are highlighted). */
  part?: string;
  periodRow?: number;
  /** The exact field of the leg (`price_type`, `price.observation`): the note is shown on it. */
  field?: string;
}

/** The refusal shown on one field of the leg (same test id as the leg-level note). */
function FieldNote({ p, note }: { p: string; note: LegNote }) {
  return (
    <div role="alert" className="mt-1.5 rounded-md border border-error-line bg-error-tint px-2.5 py-1.5 text-xs text-error" data-testid={`${p}-refusal`} data-part={note.part ?? ''} data-field={note.field ?? ''}>
      <p className="font-medium">{note.lead}</p>
      {note.engineMessage ? <p className="mt-1 text-[11px] text-fg-muted">Engine message: {note.engineMessage}</p> : null}
    </div>
  );
}

export function priceCurrency(leg: LegForm, curves: CommodityCurveResponse[], spots: SpotPriceResponse[]): { currency?: string; unit?: string | null } {
  if (leg.priceKind === 'futures') {
    const c = curves.find(x => x.id === leg.curveId);
    return { currency: c?.currency, unit: c?.unit };
  }
  if (leg.priceKind === 'spot') {
    const s = spots.find(x => x.id === leg.spotId);
    return { currency: s?.currency, unit: s?.unit };
  }
  return {};
}

export default function LegEditor({
  index,
  leg,
  onChange,
  onDirection,
  currency,
  unit,
  note,
}: {
  index: 0 | 1;
  leg: LegForm;
  onChange: (update: (leg: LegForm) => LegForm) => void;
  onDirection: (p: 'Pay' | 'Receive') => void;
  /** The trade's price currency (from the floating source), checked against the discount curve. */
  currency?: string;
  unit?: string | null;
  /** A refused price about this leg. */
  note?: LegNote | null;
}) {
  const set = (patch: Partial<LegForm>) => onChange(l => ({ ...l, ...patch }));
  const n = legPeriodCount(leg);
  const p = `leg${index + 1}`;
  const priceUnit = currency ? `${currency}${unit ? `/${unit}` : ''}` : undefined;
  // A note on an exact field goes on that field when the field is on screen; on the leg otherwise.
  const onPriceType = note?.field === 'price_type' ? note : null;
  const onObservation = note?.field === 'price.observation' && leg.priceKind === 'futures' ? note : null;
  const legLevel = note && !onPriceType && !onObservation ? note : null;
  const invalid = 'ring-1 ring-error-line';

  return (
    <section className="rounded-xl border border-line bg-surface-raised p-5" data-testid={`${p}-editor`} aria-label={`Leg ${index + 1}`}>
      <div className="mb-4 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-fg">Leg {index + 1}</h2>
        <div className="flex rounded-lg border border-line-strong p-0.5 text-xs" role="radiogroup" aria-label={`Leg ${index + 1} direction`}>
          {(['Pay', 'Receive'] as const).map(d => (
            <button
              key={d}
              type="button"
              role="radio"
              aria-checked={leg.payReceive === d}
              onClick={() => onDirection(d)}
              className={`rounded-md px-3 py-1 ${leg.payReceive === d ? 'bg-accent text-accent-fg' : 'text-fg-secondary hover:bg-surface-sunken'}`}
              data-testid={`${p}-${d.toLowerCase()}`}
            >
              {d}
            </button>
          ))}
        </div>
      </div>

      {legLevel ? (
        <div role="alert" className="mb-4 rounded-lg border border-error-line bg-error-tint px-3 py-2 text-sm text-error" data-testid={`${p}-refusal`} data-part={legLevel.part ?? ''} data-field="">
          <p className="font-medium">{legLevel.lead}</p>
          {legLevel.engineMessage ? <p className="mt-1 text-[11px] text-fg-muted">Engine message: {legLevel.engineMessage}</p> : null}
        </div>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Price" htmlFor={`${p}-kind`}>
          <select
            id={`${p}-kind`}
            value={leg.priceKind}
            onChange={e => set({ priceKind: e.target.value as PriceKind })}
            className={`${inputClass} ${onPriceType ? invalid : ''}`}
            aria-invalid={onPriceType ? true : undefined}
            data-testid={`${p}-kind`}
          >
            {(Object.keys(KIND_LABEL) as PriceKind[]).map(k => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
          {onPriceType ? <FieldNote p={p} note={onPriceType} /> : null}
        </Field>

        {leg.priceKind === 'fixed' ? (
          <Field
            label="Fixed price"
            unit={priceUnit}
            htmlFor={leg.fixedPerPeriod ? undefined : `${p}-fixed`}
            aside={
              <label className="flex items-center gap-1.5 text-xs text-fg-secondary">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5"
                  aria-label="One price per period"
                  checked={leg.fixedPerPeriod}
                  onChange={e => set({ fixedPerPeriod: e.target.checked, fixedPrices: resize(leg.fixedPrices.length ? leg.fixedPrices : [leg.fixedPrice], n, leg.fixedPrice) })}
                />
                Per period
              </label>
            }
          >
            {leg.fixedPerPeriod ? (
              <p className="border border-transparent py-2 text-sm text-fg-muted" data-testid={`${p}-fixed-per-period-note`}>
                Set per period below.
              </p>
            ) : (
              <NumberField id={`${p}-fixed`} value={leg.fixedPrice} onChange={v => set({ fixedPrice: v })} data-testid={`${p}-fixed-price`} />
            )}
          </Field>
        ) : null}

        {leg.priceKind === 'futures' ? (
          <>
            <Field
              label="Observation"
              htmlFor={`${p}-observation`}
              hint={
                onObservation
                  ? undefined
                  : leg.observation === 'OnePricePerPeriod'
                  ? 'Each period reads one price: the contract month of its last day, on the earlier of the payment date and that month’s last trade date.'
                  : 'The average of the contract over the period’s pricing days.'
              }
            >
              <select
                id={`${p}-observation`}
                value={leg.observation}
                onChange={e => set({ observation: e.target.value as FuturesObservation })}
                className={`${inputClass} ${onObservation ? invalid : ''}`}
                aria-invalid={onObservation ? true : undefined}
                data-testid={`${p}-observation`}
              >
                {(Object.keys(OBSERVATION_LABEL) as FuturesObservation[]).map(o => (
                  <option key={o} value={o}>
                    {OBSERVATION_LABEL[o]}
                  </option>
                ))}
              </select>
              {onObservation ? <FieldNote p={p} note={onObservation} /> : null}
            </Field>
            {leg.observation === 'OnePricePerPeriod' ? (
              <p className="self-center text-xs text-fg-muted" data-testid={`${p}-per-period-note`}>
                No nearby or roll days: a contract that settles on a period average is read once per period. Quantities are per period.
              </p>
            ) : (
              <>
                <Field label="Nearby" htmlFor={`${p}-nearby`} hint="1 = the front month on each pricing day.">
                  <NumberField id={`${p}-nearby`} integer min={1} value={leg.nearby} onChange={v => v !== null && set({ nearby: v })} data-testid={`${p}-nearby`} />
                </Field>
                <Field label="Roll days before expiry" htmlFor={`${p}-roll`}>
                  <NumberField id={`${p}-roll`} integer min={0} value={leg.rollDays} onChange={v => v !== null && set({ rollDays: v })} data-testid={`${p}-roll`} />
                </Field>
              </>
            )}
          </>
        ) : null}

        {leg.priceKind !== 'fixed' ? (
          <Field label="Spread" unit={priceUnit ?? 'price units'} htmlFor={`${p}-spread`} hint="Added to the average.">
            <NumberField id={`${p}-spread`} value={leg.spread} onChange={v => set({ spread: v })} data-testid={`${p}-spread`} />
          </Field>
        ) : null}
      </div>

      <h3 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-fg-muted">Periods</h3>
      <label className="mb-2 flex items-center gap-2 text-xs text-fg-secondary">
        <input
          type="checkbox"
          checked={leg.explicitPeriods}
          onChange={e => set({ explicitPeriods: e.target.checked, periods: leg.periods.length ? leg.periods : [{ start_date: leg.startDate, end_date: leg.endDate }] })}
          data-testid={`${p}-explicit`}
        />
        Explicit list of periods
      </label>
      {leg.explicitPeriods ? (
        <div className="space-y-1">
          {leg.periods.map((per, i) => (
            <div key={i} className={`flex items-center gap-2 ${note?.periodRow === i ? 'rounded-md ring-1 ring-error-line' : ''}`} data-testid={`${p}-period-${i}`} data-refused={note?.periodRow === i ? 'yes' : 'no'}>
              <input type="date" value={per.start_date} onChange={e => set({ periods: leg.periods.map((x, k) => (k === i ? { ...x, start_date: e.target.value } : x)) })} className={compactInputClass} aria-label={`Leg ${index + 1} period ${i + 1} start`} />
              <span className="text-fg-muted">→</span>
              <input type="date" value={per.end_date} onChange={e => set({ periods: leg.periods.map((x, k) => (k === i ? { ...x, end_date: e.target.value } : x)) })} className={compactInputClass} aria-label={`Leg ${index + 1} period ${i + 1} end`} />
              <Button size="sm" variant="ghost" onClick={() => set({ periods: leg.periods.filter((_, k) => k !== i) })}>
                Remove
              </Button>
            </div>
          ))}
          <Button size="sm" onClick={() => set({ periods: [...leg.periods, { start_date: '', end_date: '' }] })}>
            + Add period
          </Button>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Start" htmlFor={`${p}-start`}>
            <input id={`${p}-start`} type="date" value={leg.startDate} onChange={e => set({ startDate: e.target.value })} className={inputClass} data-testid={`${p}-start`} />
          </Field>
          <Field label="End" htmlFor={`${p}-end`}>
            <input id={`${p}-end`} type="date" value={leg.endDate} onChange={e => set({ endDate: e.target.value })} className={inputClass} data-testid={`${p}-end`} />
          </Field>
          <Field label="Frequency" htmlFor={`${p}-freq`}>
            <select id={`${p}-freq`} value={leg.frequency} onChange={e => set({ frequency: e.target.value as LegForm['frequency'] })} className={inputClass}>
              {PERIOD_FREQUENCIES.map(f => (
                <option key={f}>{f}</option>
              ))}
            </select>
          </Field>
        </div>
      )}
      <p className="mt-1 text-[11px] text-fg-muted">{n} period{n === 1 ? '' : 's'}</p>

      {leg.priceKind === 'fixed' && leg.fixedPerPeriod ? (
        <PerPeriod label="Fixed price" values={resize(leg.fixedPrices, n, leg.fixedPrice)} onChange={v => set({ fixedPrices: v })} legIndex={index} />
      ) : null}

      <h3 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-fg-muted">Quantity</h3>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Quantity"
          unit={unit ?? undefined}
          htmlFor={leg.quantityPerPeriod ? undefined : `${p}-qty`}
          aside={
            <label className="flex items-center gap-1.5 text-xs text-fg-secondary">
              <input
                type="checkbox"
                className="h-3.5 w-3.5"
                aria-label="One quantity per period"
                checked={leg.quantityPerPeriod}
                onChange={e => set({ quantityPerPeriod: e.target.checked, quantities: resize(leg.quantities.length ? leg.quantities : [leg.quantity], n, leg.quantity) })}
              />
              Per period
            </label>
          }
        >
          {leg.quantityPerPeriod ? (
            <p className="border border-transparent py-2 text-sm text-fg-muted" data-testid={`${p}-quantity-per-period-note`}>
              Set per period below.
            </p>
          ) : (
            <NumberField id={`${p}-qty`} min={0} value={leg.quantity} onChange={v => set({ quantity: v })} data-testid={`${p}-quantity`} />
          )}
        </Field>
        <Field label="Quantity basis" htmlFor={`${p}-basis`}>
          <select id={`${p}-basis`} value={leg.quantityBasis} onChange={e => set({ quantityBasis: e.target.value as LegForm['quantityBasis'] })} className={inputClass} data-testid={`${p}-quantity-basis`}>
            <option value="PerPeriod">Per period</option>
            <option value="PerPricingDay" disabled={leg.priceKind === 'futures' && leg.observation === 'OnePricePerPeriod'}>
              Per pricing day
            </option>
          </select>
        </Field>
      </div>
      {leg.quantityPerPeriod ? <PerPeriod label="Quantity" values={resize(leg.quantities, n, leg.quantity)} onChange={v => set({ quantities: v })} legIndex={index} /> : null}

      <h3 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-fg-muted">Payment</h3>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Calendar" htmlFor={`${p}-paycal`}>
          <select id={`${p}-paycal`} value={leg.paymentCalendar} onChange={e => set({ paymentCalendar: e.target.value })} className={inputClass}>
            {calendarOptions(leg.paymentCalendar).map(c => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </Field>
        <Field label="Lag (business days)" htmlFor={`${p}-lag`}>
          <NumberField id={`${p}-lag`} integer min={0} value={leg.paymentLag} onChange={v => v !== null && set({ paymentLag: v })} />
        </Field>
        <Field label="Convention" htmlFor={`${p}-conv`}>
          <select id={`${p}-conv`} value={leg.paymentConvention} onChange={e => set({ paymentConvention: e.target.value })} className={inputClass}>
            {BUSINESS_DAY_CONVENTIONS.map(c => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </Field>
      </div>
    </section>
  );
}

function PerPeriod({ label, values, onChange, legIndex }: { label: string; values: Array<number | null>; onChange: (v: Array<number | null>) => void; legIndex: number }) {
  if (values.length === 0) return <p className="mt-2 text-xs text-fg-muted">Set the periods first.</p>;
  return (
    <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-6">
      {values.map((v, i) => (
        <label key={i} className="text-[11px] text-fg-muted">
          #{i + 1}
          <NumberField size="sm" value={v} onChange={x => onChange(values.map((y, k) => (k === i ? x : y)))} aria-label={`Leg ${legIndex + 1} ${label.toLowerCase()} period ${i + 1}`} />
        </label>
      ))}
    </div>
  );
}

/**
 * The market references one leg reads, shown in the pricing context: the
 * commodity curve (futures average) or spot price (spot average), each priced
 * only on its own date, and the leg's discount curve.
 */
export function LegMarketFields({
  index,
  leg,
  onChange,
  commodityCurves,
  spotPrices,
  rateCurves,
  currency,
  asOf,
}: {
  index: 0 | 1;
  leg: LegForm;
  onChange: (update: (leg: LegForm) => LegForm) => void;
  commodityCurves: CommodityCurveResponse[];
  spotPrices: SpotPriceResponse[];
  rateCurves: Curve[];
  currency?: string;
  asOf: string;
}) {
  const set = (patch: Partial<LegForm>) => onChange(l => ({ ...l, ...patch }));
  const curvesById = new Map(commodityCurves.map(c => [c.id, c]));
  const p = `leg${index + 1}`;
  return (
    <>
      {leg.priceKind === 'futures' ? (
        <Field label={`Leg ${index + 1} commodity curve`} htmlFor={`${p}-curve`}>
          <DatedSelect
            id={`${p}-curve`}
            value={leg.curveId}
            onChange={v => set({ curveId: v })}
            testId={`${p}-curve`}
            asOf={asOf}
            exactDate
            placeholder="Choose a commodity curve…"
            options={commodityCurves.map(c => ({
              id: c.id,
              label: `${c.name} · ${c.contract.id} · ${c.currency}${basisLabel(c, curvesById) ? ` · ${basisLabel(c, curvesById)}` : ''}`,
              date: c.as_of_date,
            }))}
          />
        </Field>
      ) : leg.priceKind === 'spot' ? (
        <Field label={`Leg ${index + 1} spot price`} htmlFor={`${p}-spot`}>
          <DatedSelect
            id={`${p}-spot`}
            value={leg.spotId}
            onChange={v => set({ spotId: v })}
            testId={`${p}-spot`}
            asOf={asOf}
            exactDate
            placeholder="Choose a spot price…"
            options={spotPrices.map(s => ({
              id: s.id,
              label: `${s.name} · ${s.currency}${spotBasisOf(s) ? ` · basis to ${spotPrices.find(x => x.id === spotBasisOf(s)!.base_commodity_spot_price_id)?.name ?? 'another spot price'}` : ''}`,
              date: s.as_of_date,
            }))}
          />
        </Field>
      ) : (
        <Field label={`Leg ${index + 1} price`}>
          <p className="flex min-h-[38px] items-center text-sm text-fg-muted">Fixed price: no market price read.</p>
        </Field>
      )}
      <Field label={`Leg ${index + 1} discount curve`} htmlFor={`${p}-disc`}>
        <RateCurvePicker id={`${p}-disc`} value={leg.discountCurveId} onChange={id => set({ discountCurveId: id })} curves={rateCurves} currency={currency} testId={`${p}-discount`} />
      </Field>
    </>
  );
}
