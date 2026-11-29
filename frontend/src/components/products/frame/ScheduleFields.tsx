// Shared trade-body sub-components: the schedule (start, end, tenor,
// frequency, calendar, conventions, date generation / stub), the payment
// terms (lag, convention, calendar) and the notional. Every product that has
// them uses these, so the labels, order and controls are the same everywhere.
import type { ReactNode } from 'react';
import NumberField from '../../ui/NumberField';
import { BUSINESS_DAY_CONVENTIONS, CALENDARS, DAY_COUNTERS, FREQUENCIES } from '../../../lib/types';
import { TENOR_YEARS, addYears, isWeekend, wholeYearsBetween } from '../tradeDefaults';
import { Field, FieldNote, OptionSelect, inputClass } from './layout';

export const DATE_GENERATION_LABELS: Record<string, string> = {
  Backward: 'Backward (stub at the start)',
  Forward: 'Forward (stub at the end)',
};

export interface ScheduleValue {
  start: string;
  end: string;
  frequency?: string;
  calendar?: string;
  convention?: string;
  terminationConvention?: string;
  rule?: string;
}

export interface ScheduleFieldsProps {
  /** Prefix of the control ids (`<prefix>-start`, `<prefix>-end`, …). */
  idPrefix: string;
  value: ScheduleValue;
  /** A partial update (keys of `ScheduleValue`). */
  onChange: (patch: Partial<ScheduleValue>) => void;
  /** Show a tenor picker between start and maturity (keeps the tenor when the start moves). */
  tenor?: boolean;
  /** Which optional fields to show (the ones present in `value` by default). */
  show?: Partial<Record<'frequency' | 'calendar' | 'convention' | 'terminationConvention' | 'rule', boolean>>;
  /** Date generation rules offered (default Backward, Forward). */
  rules?: readonly string[];
  /** Frequencies offered (default: every frequency). */
  frequencies?: readonly string[];
  startLabel?: string;
  endLabel?: string;
  /** Error under the dates. */
  datesError?: ReactNode;
  /** Extra fields appended to the grid row (leg frequencies, …). */
  children?: ReactNode;
  /** Called when the user edits the dates (pages stop deriving them from the As-Of). */
  onDatesTouched?: () => void;
  /** Only the conventions (the dates are shown elsewhere, e.g. shared by two legs). */
  hideDates?: boolean;
}

/**
 * Schedule fields, in order: Start date, Tenor, Maturity date, Frequency,
 * Calendar, Date adjustment, Maturity adjustment, Date generation. Render
 * inside a `FieldGrid`.
 */
export function ScheduleFields({
  idPrefix,
  value,
  onChange,
  tenor = false,
  show,
  rules = ['Backward', 'Forward'],
  frequencies = FREQUENCIES,
  startLabel = 'Start date',
  endLabel = 'Maturity date',
  datesError,
  children,
  onDatesTouched,
  hideDates = false,
}: ScheduleFieldsProps) {
  const has = (k: keyof NonNullable<ScheduleFieldsProps['show']>) => show?.[k] ?? value[k] !== undefined;
  const years = wholeYearsBetween(value.start, value.end);
  return (
    <>
      {hideDates ? null : (
        <>
          <Field label={startLabel} htmlFor={`${idPrefix}-start`}>
            <input
              id={`${idPrefix}-start`}
              type="date"
              value={value.start}
              onChange={e => {
                const v = e.target.value;
                onDatesTouched?.();
                // With a tenor picker the tenor is kept when the start moves.
                onChange(tenor && years && v ? { start: v, end: addYears(v, years) } : { start: v });
              }}
              className={inputClass}
            />
            {isWeekend(value.start) ? <FieldNote tone="warn">This date is a weekend; the schedule convention moves it.</FieldNote> : null}
          </Field>
          {tenor ? (
            <Field label="Tenor" htmlFor={`${idPrefix}-tenor`}>
              <select
                id={`${idPrefix}-tenor`}
                value={years ?? ''}
                onChange={e => {
                  const y = Number(e.target.value);
                  onDatesTouched?.();
                  if (y) onChange({ end: addYears(value.start, y) });
                }}
                className={inputClass}
              >
                {years === null && <option value="">Custom</option>}
                {TENOR_YEARS.map(y => (
                  <option key={y} value={y}>
                    {y}Y
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label={endLabel} htmlFor={`${idPrefix}-end`} error={typeof datesError === 'string' ? datesError : undefined}>
            <input
              id={`${idPrefix}-end`}
              type="date"
              value={value.end}
              onChange={e => {
                onDatesTouched?.();
                onChange({ end: e.target.value });
              }}
              className={inputClass}
            />
          </Field>
        </>
      )}
      {has('frequency') ? (
        <Field label="Frequency" htmlFor={`${idPrefix}-freq`}>
          <OptionSelect id={`${idPrefix}-freq`} value={value.frequency ?? ''} options={frequencies} onChange={v => onChange({ frequency: v })} />
        </Field>
      ) : null}
      {has('calendar') ? (
        <Field label="Calendar" htmlFor={`${idPrefix}-calendar`}>
          <OptionSelect id={`${idPrefix}-calendar`} value={value.calendar ?? ''} options={CALENDARS} onChange={v => onChange({ calendar: v })} />
        </Field>
      ) : null}
      {has('convention') ? (
        <Field label="Date adjustment" htmlFor={`${idPrefix}-bdc`}>
          <OptionSelect id={`${idPrefix}-bdc`} value={value.convention ?? ''} options={BUSINESS_DAY_CONVENTIONS} onChange={v => onChange({ convention: v })} />
        </Field>
      ) : null}
      {has('terminationConvention') ? (
        <Field label="Maturity adjustment" htmlFor={`${idPrefix}-term-bdc`}>
          <OptionSelect
            id={`${idPrefix}-term-bdc`}
            value={value.terminationConvention ?? ''}
            options={BUSINESS_DAY_CONVENTIONS}
            onChange={v => onChange({ terminationConvention: v })}
          />
        </Field>
      ) : null}
      {has('rule') ? (
        <Field label="Date generation" htmlFor={`${idPrefix}-rule`}>
          <OptionSelect id={`${idPrefix}-rule`} value={value.rule ?? ''} options={rules} labels={DATE_GENERATION_LABELS} onChange={v => onChange({ rule: v })} />
        </Field>
      ) : null}
      {children}
    </>
  );
}

/** Payment terms: lag (business days), convention, calendar. Render inside a `FieldGrid`. */
export function PaymentFields({
  idPrefix,
  lag,
  onLag,
  convention,
  onConvention,
  calendar,
  onCalendar,
}: {
  idPrefix: string;
  lag?: number;
  onLag?: (v: number) => void;
  convention?: string;
  onConvention?: (v: string) => void;
  calendar?: string;
  onCalendar?: (v: string) => void;
}) {
  return (
    <>
      {onLag ? (
        <Field label="Payment lag (bd)" htmlFor={`${idPrefix}-pay-lag`}>
          <NumberField id={`${idPrefix}-pay-lag`} integer value={lag ?? 0} onChange={v => onLag(v ?? 0)} min={0} />
        </Field>
      ) : null}
      {onConvention ? (
        <Field label="Payment adjustment" htmlFor={`${idPrefix}-pay-bdc`}>
          <OptionSelect id={`${idPrefix}-pay-bdc`} value={convention ?? ''} options={BUSINESS_DAY_CONVENTIONS} onChange={onConvention} />
        </Field>
      ) : null}
      {onCalendar ? (
        <Field label="Payment calendar" htmlFor={`${idPrefix}-pay-calendar`}>
          <OptionSelect id={`${idPrefix}-pay-calendar`} value={calendar ?? ''} options={CALENDARS} onChange={onCalendar} />
        </Field>
      ) : null}
    </>
  );
}

/** Notional (or face amount / quantity) with its currency in the label. */
export function NotionalField({
  id,
  label = 'Notional',
  currency,
  value,
  onChange,
  error,
}: {
  id: string;
  label?: string;
  currency?: string;
  value: number | null;
  onChange: (v: number | null) => void;
  error?: string | null;
}) {
  return (
    <Field label={`${label}${currency ? ` (${currency})` : ''}`} htmlFor={id} error={error}>
      <NumberField id={id} value={value} onChange={onChange} min={0} />
    </Field>
  );
}

/** A day count select. */
export function DayCountField({ id, label = 'Day count', value, onChange }: { id: string; label?: string; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={label} htmlFor={id}>
      <OptionSelect id={id} value={value} options={DAY_COUNTERS} onChange={onChange} />
    </Field>
  );
}
