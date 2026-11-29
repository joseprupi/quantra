// A stored rate curve (`/v1/curves`) used to discount commodity payments.
// The option shows the curve's currency and date; a currency different from
// the one the prices are quoted in is flagged before anything is priced
// (no conversion is ever done).
import { useEffect, useState } from 'react';
import { compactInputClass, inputClass } from '../../../components/ui/Field';
import { getSavedCurves, refreshCurves } from '../../../lib/storage/curves';
import { isTradeOwned, type Curve } from '../../../lib/types';

/** Saved yield curves (inflation curves cannot discount). */
export function useRateCurves(): Curve[] {
  const [curves, setCurves] = useState<Curve[]>(() => getSavedCurves().filter(isRateCurve));
  useEffect(() => {
    let live = true;
    void refreshCurves()
      .then(all => live && setCurves(all.filter(isRateCurve)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return curves;
}

function isRateCurve(c: Curve): boolean {
  return c.role !== 'inflation' && !c.inflation_curve && !isTradeOwned(c);
}

export function curveLabel(c: Curve): string {
  return [c.name || c.id, c.currency, c.reference_date].filter(Boolean).join(' · ');
}

export default function RateCurvePicker({
  id,
  value,
  onChange,
  curves,
  currency,
  compact,
  ariaLabel,
  testId,
}: {
  id?: string;
  value: string;
  onChange: (curveId: string) => void;
  curves: Curve[];
  /** The currency the prices are quoted in (mismatch flagged). */
  currency?: string;
  compact?: boolean;
  ariaLabel?: string;
  testId?: string;
}) {
  const selected = curves.find(c => c.id === value);
  const mismatch = selected?.currency && currency && selected.currency !== currency;
  return (
    <div>
      <select id={id} value={value} onChange={e => onChange(e.target.value)} className={compact ? compactInputClass : inputClass} aria-label={ariaLabel} data-testid={testId}>
        <option value="">Choose a discount curve…</option>
        {value && !selected ? <option value={value}>Unknown curve {value}</option> : null}
        {curves.map(c => (
          <option key={c.id} value={c.id}>
            {curveLabel(c)}
          </option>
        ))}
      </select>
      {mismatch ? (
        <p className="mt-1 text-xs text-warn" data-testid="currency-mismatch">
          This curve is in {selected!.currency}; the prices are in {currency}. Pricing refuses a mismatch (no conversion).
        </p>
      ) : null}
    </div>
  );
}
