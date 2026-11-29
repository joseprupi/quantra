import { useState } from 'react';
import {
  BUSINESS_DAY_CONVENTIONS,
  CALENDARS,
  CPI_INTERPOLATION_TYPES,
  DAY_COUNTERS,
  TIME_UNITS,
  type Curve,
  type InflationCurveConfig,
  type InflationPointWrapper,
  type Period,
} from '../../lib/types';
import { useMdQuoteOptions } from '../../hooks/useMdQuoteOptions';
import NumberField from '../ui/NumberField';
import { localIsoDateInYears, todayIso } from '../../lib/time';

interface Props {
  point?: InflationPointWrapper;
  kind: InflationCurveConfig['kind'];
  defaultObservationLag: Period;
  defaultCalendar: InflationPointWrapper['point']['calendar'];
  defaultPaymentConvention: InflationPointWrapper['point']['payment_convention'];
  defaultDayCounter: InflationPointWrapper['point']['day_counter'];
  defaultDiscountCurveId?: string;
  availableDiscountCurves?: Curve[];
  onSave: (point: InflationPointWrapper) => void;
  onCancel: () => void;
}

type MaturityMode = 'tenor' | 'dates';

function makeDefaultPoint(
  kind: InflationCurveConfig['kind'],
  observationLag: Period,
  calendar: InflationPointWrapper['point']['calendar'],
  paymentConvention: InflationPointWrapper['point']['payment_convention'],
  dayCounter: InflationPointWrapper['point']['day_counter'],
  discountCurveId?: string,
): InflationPointWrapper {
  return {
    point_type: kind === 'YoYInflation' ? 'YearOnYearInflationSwapHelper' : 'ZeroCouponInflationSwapHelper',
    point: {
      tenor: { n: 5, unit: 'Years' },
      quote_value: 0.0225,
      swap_observation_lag: observationLag,
      calendar,
      payment_convention: paymentConvention,
      day_counter: dayCounter,
      observation_interpolation: 'AsIndex',
      ...(kind === 'YoYInflation' ? { nominal_curve_id: discountCurveId || '' } : {}),
    },
  };
}

export default function InflationPointEditor({
  point,
  kind,
  defaultObservationLag,
  defaultCalendar,
  defaultPaymentConvention,
  defaultDayCounter,
  defaultDiscountCurveId,
  availableDiscountCurves = [],
  onSave,
  onCancel,
}: Props) {
  // Quote ids come from the market-data catalog (the orchestrator resolves
  // them at pricing time); values shown at the global As-Of for reference.
  const { quotes, quotesError, asOfDate: quotesAsOf } = useMdQuoteOptions();
  const [currentPoint, setCurrentPoint] = useState<InflationPointWrapper>(() => (
    point
      ? JSON.parse(JSON.stringify(point))
      : makeDefaultPoint(kind, defaultObservationLag, defaultCalendar, defaultPaymentConvention, defaultDayCounter, defaultDiscountCurveId)
  ));
  const [useQuoteRef, setUseQuoteRef] = useState<boolean>(!!point?.point.quote_id);
  const [maturityMode, setMaturityMode] = useState<MaturityMode>(() => (
    point?.point.start_date || point?.point.end_date ? 'dates' : 'tenor'
  ));

  const inputClass = 'w-full px-3 py-2 bg-surface-raised border border-line-strong rounded-lg text-sm text-fg focus:outline-none focus:border-accent transition-colors';
  const labelClass = 'block text-xs text-fg-muted mb-1 font-medium';
  const helperLabel = kind === 'YoYInflation' ? 'Year-on-Year Swap' : 'Zero Coupon Swap';
  const p = currentPoint.point;

  const updateField = (field: keyof InflationPointWrapper['point'], value: unknown) => {
    setCurrentPoint((prev) => ({
      ...prev,
      point_type: kind === 'YoYInflation' ? 'YearOnYearInflationSwapHelper' : 'ZeroCouponInflationSwapHelper',
      point: {
        ...prev.point,
        [field]: value,
      },
    }));
  };

  const handleSave = () => {
    const normalized: InflationPointWrapper = {
      point_type: kind === 'YoYInflation' ? 'YearOnYearInflationSwapHelper' : 'ZeroCouponInflationSwapHelper',
      point: {
        ...currentPoint.point,
        ...(kind === 'YoYInflation'
          ? { nominal_curve_id: currentPoint.point.nominal_curve_id || defaultDiscountCurveId || '' }
          : { nominal_curve_id: undefined }),
      },
    };
    onSave(normalized);
  };

  return (
    <div className="bg-surface-sunken rounded-xl p-5 border border-line">
      <h3 className="text-sm font-semibold text-fg mb-4">
        {point ? 'Edit Helper' : 'Add Helper'}
      </h3>

      <div className="mb-4">
        <label className={labelClass}>Helper Type</label>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            className="px-3 py-1.5 text-xs font-medium rounded-lg bg-accent text-accent-fg"
          >
            {helperLabel}
          </button>
        </div>
      </div>

      <div className="mb-4">
        <div className="flex items-center gap-3 mb-2">
          <label className="flex items-center gap-1.5 text-xs text-fg-secondary cursor-pointer">
            <input
              type="radio"
              checked={!useQuoteRef}
              onChange={() => {
                setUseQuoteRef(false);
                updateField('quote_id', undefined);
              }}
              className="text-accent"
            />
            Inline rate
          </label>
          <label className="flex items-center gap-1.5 text-xs text-fg-secondary cursor-pointer">
            <input
              type="radio"
              checked={useQuoteRef}
              onChange={() => setUseQuoteRef(true)}
              className="text-accent"
            />
            Quote reference
          </label>
        </div>
        {useQuoteRef ? (
          <div>
            <label className={labelClass}>Quote ID</label>
            <select
              value={p.quote_id || ''}
              onChange={e => {
                updateField('quote_id', e.target.value || undefined);
                updateField('quote_value', undefined);
              }}
              className={inputClass}
            >
              <option value="">— Select quote —</option>
              {quotes.map((quote) => (
                <option key={quote.id} value={quote.id}>
                  {quote.id}
                  {quote.value !== null ? ` — ${(quote.value * 100).toFixed(3)}% @ ${quote.resolvedAsOf ?? quotesAsOf}` : ''}
                </option>
              ))}
            </select>
            {quotesError && <p className="text-xs text-error mt-1">{quotesError}</p>}
            {!quotesError && quotes.length === 0 && (
              <p className="text-xs text-warn mt-1">No market-data series. Create one in the Quote Book first.</p>
            )}
          </div>
        ) : (
          <div>
            <label className={labelClass}>Rate (%)</label>
            <NumberField
              value={typeof p.quote_value === 'number' ? p.quote_value : null}
              unit="%"
              onChange={v => {
                updateField('quote_value', v ?? undefined);
                updateField('quote_id', undefined);
              }}
              inputClassName={`${inputClass} pr-7`}
              aria-label="Rate (%)"
            />
          </div>
        )}
      </div>

      <div className="mb-4">
        <label className={labelClass}>Maturity Definition</label>
        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={() => {
              setMaturityMode('tenor');
              updateField('start_date', undefined);
              updateField('end_date', undefined);
              updateField('tenor', p.tenor || { n: 5, unit: 'Years' });
            }}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
              maturityMode === 'tenor' ? 'bg-accent text-accent-fg' : 'bg-surface-raised text-fg-secondary border border-line-strong hover:bg-surface-hover'
            }`}
          >
            Tenor
          </button>
          <button
            type="button"
            onClick={() => {
              setMaturityMode('dates');
              updateField('tenor', undefined);
              updateField('start_date', p.start_date || todayIso());
              updateField('end_date', p.end_date || localIsoDateInYears(5));
            }}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
              maturityMode === 'dates' ? 'bg-accent text-accent-fg' : 'bg-surface-raised text-fg-secondary border border-line-strong hover:bg-surface-hover'
            }`}
          >
            Explicit Dates
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        {maturityMode === 'tenor' ? (
          <div>
            <label className={labelClass}>Tenor</label>
            <div className="flex gap-2">
              <NumberField
                integer
                min={1}
                value={p.tenor?.n ?? 5}
                onChange={v => v !== null && updateField('tenor', { ...(p.tenor || { n: 5, unit: 'Years' }), n: v })}
                inputClassName={inputClass}
                className="w-20"
                aria-label="Tenor length"
              />
              <select
                value={p.tenor?.unit || 'Years'}
                onChange={e => updateField('tenor', { ...(p.tenor || { n: 5, unit: 'Years' }), unit: e.target.value as any })}
                className={inputClass}
              >
                {TIME_UNITS.map(unit => <option key={unit}>{unit}</option>)}
              </select>
            </div>
          </div>
        ) : (
          <>
            <div>
              <label className={labelClass}>Start Date</label>
              <input type="date" value={p.start_date || ''} onChange={e => updateField('start_date', e.target.value || undefined)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>End Date</label>
              <input type="date" value={p.end_date || ''} onChange={e => updateField('end_date', e.target.value || undefined)} className={inputClass} />
            </div>
          </>
        )}

        <div>
          <label className={labelClass}>Swap Observation Lag</label>
          <div className="flex gap-2">
            <NumberField
              integer
              min={0}
              value={p.swap_observation_lag.n}
              onChange={v => v !== null && updateField('swap_observation_lag', { ...p.swap_observation_lag, n: v })}
              inputClassName={inputClass}
              className="w-20"
              aria-label="Swap observation lag"
            />
            <select
              value={p.swap_observation_lag.unit}
              onChange={e => updateField('swap_observation_lag', { ...p.swap_observation_lag, unit: e.target.value as any })}
              className={inputClass}
            >
              {TIME_UNITS.map(unit => <option key={unit}>{unit}</option>)}
            </select>
          </div>
        </div>

        <div>
          <label className={labelClass}>Calendar</label>
          <select value={p.calendar} onChange={e => updateField('calendar', e.target.value as any)} className={inputClass}>
            {CALENDARS.map(calendar => <option key={calendar}>{calendar}</option>)}
          </select>
        </div>

        <div>
          <label className={labelClass}>Payment Convention</label>
          <select value={p.payment_convention} onChange={e => updateField('payment_convention', e.target.value as any)} className={inputClass}>
            {BUSINESS_DAY_CONVENTIONS.map(convention => <option key={convention}>{convention}</option>)}
          </select>
        </div>

        <div>
          <label className={labelClass}>Helper Day Counter</label>
          <select value={p.day_counter} onChange={e => updateField('day_counter', e.target.value as any)} className={inputClass}>
            {DAY_COUNTERS.map(counter => <option key={counter}>{counter}</option>)}
          </select>
        </div>

        <div>
          <label className={labelClass}>Observation Interpolation</label>
          <select value={p.observation_interpolation} onChange={e => updateField('observation_interpolation', e.target.value as any)} className={inputClass}>
            {CPI_INTERPOLATION_TYPES.map(interpolation => <option key={interpolation}>{interpolation}</option>)}
          </select>
        </div>

        {kind === 'YoYInflation' && (
          <div className="col-span-2">
            <label className={labelClass}>Nominal Curve ID</label>
            <select
              value={p.nominal_curve_id || defaultDiscountCurveId || ''}
              onChange={e => updateField('nominal_curve_id', e.target.value || undefined)}
              className={inputClass}
            >
              <option value="">— Select nominal curve —</option>
              {availableDiscountCurves.map(curve => (
                <option key={curve.id} value={curve.id}>{curve.name}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className="flex gap-2 mt-5">
        <button onClick={onCancel} className="flex-1 px-4 py-2 text-sm font-medium text-fg-secondary bg-surface-raised border border-line-strong rounded-lg hover:bg-surface-sunken">
          Cancel
        </button>
        <button onClick={handleSave} className="flex-1 px-4 py-2 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover">
          {point ? 'Update' : 'Add Helper'}
        </button>
      </div>
    </div>
  );
}
