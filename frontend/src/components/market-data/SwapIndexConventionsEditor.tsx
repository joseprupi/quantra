/**
 * Editor for the conventions of the swap index a swaption vol surface / a
 * Hull-White calibration uses (`pricing.swap_indices[]`). Collapsed by
 * default: the summary line shows the effective conventions and where the
 * defaults come from; expanding it lets the user edit every leg convention.
 * Engine restrictions for the current purpose are listed underneath.
 */
import { BUSINESS_DAY_CONVENTIONS, CALENDARS, DATE_GENERATION_RULES, DAY_COUNTERS, FREQUENCIES, TIME_UNITS } from '../../lib/types';
import type { TimeUnit } from '../../lib/types';
import { summarizeSwapIndexConventions, type SwapIndexConventions } from '../../lib/swapIndexConventions';
import { formStyles } from '../ui/formStyles';

interface Props {
  swapIndexId: string;
  conventions: SwapIndexConventions;
  /** Where the defaults come from (market table / index). */
  source: string;
  /** True when the user changed something away from the market defaults. */
  edited: boolean;
  onChange: (next: SwapIndexConventions) => void;
  onReset: () => void;
  /** Engine restrictions violated for the current purpose (blocks the action). */
  problems?: string[];
}

function withCurrent(options: readonly string[], current: string): string[] {
  return options.includes(current) ? [...options] : [current, ...options];
}

export default function SwapIndexConventionsEditor({
  swapIndexId,
  conventions: c,
  source,
  edited,
  onChange,
  onReset,
  problems = [],
}: Props) {
  const inputClass = formStyles.input;
  const labelClass = formStyles.compactLabel;
  const set = <K extends keyof SwapIndexConventions>(key: K, value: SwapIndexConventions[K]) =>
    onChange({ ...c, [key]: value });

  const select = (key: keyof SwapIndexConventions, label: string, options: readonly string[]) => (
    <div>
      <label className={labelClass}>{label}</label>
      <select
        className={inputClass}
        value={String(c[key])}
        onChange={(e) => set(key, e.target.value as never)}
      >
        {withCurrent(options, String(c[key])).map((o) => (
          <option key={o} value={o}>{o}</option>
        ))}
      </select>
    </div>
  );
  const checkbox = (key: keyof SwapIndexConventions, label: string) => (
    <label className="flex items-center gap-2 text-xs text-fg-secondary pt-5">
      <input
        type="checkbox"
        checked={c[key] === true}
        onChange={(e) => set(key, e.target.checked as never)}
      />
      {label}
    </label>
  );

  return (
    <div className="border border-line rounded-lg bg-surface-raised" data-testid="swap-index-conventions">
      <details>
        <summary className="cursor-pointer px-3 py-2 text-xs text-fg-secondary">
          <span className="font-semibold text-fg">Swap index conventions</span>
          {swapIndexId ? <span className="font-mono"> {swapIndexId}</span> : null}
          <span>: {c.kind === 'OisSwapIndex' ? 'OIS' : 'IBOR'}, {summarizeSwapIndexConventions(c)}</span>
          {edited && <span className="ml-1 text-warn">(edited)</span>}
        </summary>
        <div className="px-3 pb-3 space-y-3">
          <p className="text-[11px] text-fg-muted">
            Defaults: {source} Calendars and spot days follow the float index. These conventions build the ATM forward swaps the engine samples and calibrates on.
          </p>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className={labelClass}>Spot days</label>
              <input
                type="number"
                min={0}
                className={inputClass}
                value={c.spot_days}
                onChange={(e) => set('spot_days', Math.max(0, parseInt(e.target.value, 10) || 0))}
              />
            </div>
            {select('calendar', 'Swap index calendar', CALENDARS)}
            {select('business_day_convention', 'Swap index BDC', BUSINESS_DAY_CONVENTIONS)}
          </div>
          <div className="grid grid-cols-3 gap-3">
            {select('fixed_frequency', 'Fixed frequency', FREQUENCIES)}
            {select('fixed_day_counter', 'Fixed day counter', DAY_COUNTERS)}
            {select('fixed_calendar', 'Fixed calendar', CALENDARS)}
            {select('fixed_bdc', 'Fixed BDC', BUSINESS_DAY_CONVENTIONS)}
            {select('fixed_term_bdc', 'Fixed termination BDC', BUSINESS_DAY_CONVENTIONS)}
            {select('fixed_date_rule', 'Fixed date rule', DATE_GENERATION_RULES)}
            {checkbox('fixed_eom', 'Fixed leg end of month')}
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className={labelClass}>Float tenor</label>
              <div className="flex gap-2">
                <input
                  type="number"
                  min={1}
                  className={inputClass}
                  value={c.float_tenor.n}
                  onChange={(e) => set('float_tenor', { ...c.float_tenor, n: Math.max(1, parseInt(e.target.value, 10) || 1) })}
                />
                <select
                  className={inputClass}
                  value={c.float_tenor.unit}
                  onChange={(e) => set('float_tenor', { ...c.float_tenor, unit: e.target.value as TimeUnit })}
                >
                  {TIME_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                </select>
              </div>
            </div>
            {select('float_calendar', 'Float calendar', CALENDARS)}
            {select('float_bdc', 'Float BDC', BUSINESS_DAY_CONVENTIONS)}
            {select('float_term_bdc', 'Float termination BDC', BUSINESS_DAY_CONVENTIONS)}
            {select('float_date_rule', 'Float date rule', DATE_GENERATION_RULES)}
            {checkbox('float_eom', 'Float leg end of month')}
          </div>
          <div className="flex items-center justify-between">
            {checkbox('end_of_month', 'Swap index end of month')}
            <button
              type="button"
              className="px-2 py-1 text-xs border border-line-strong rounded hover:bg-surface-sunken disabled:opacity-50"
              onClick={onReset}
              disabled={!edited}
            >
              Reset to market defaults
            </button>
          </div>
        </div>
      </details>
      {problems.length > 0 && (
        <div className="px-3 pb-3 space-y-1" role="alert">
          {problems.map((p) => (
            <p key={p} className="text-xs text-warn bg-warn-tint border border-warn-line rounded px-2 py-1">{p}</p>
          ))}
        </div>
      )}
    </div>
  );
}
