// A saved-curve select with the date guard: curves dated on or before the
// as-of first, curves dated after it listed below, greyed, with the reason,
// and a message when the selected curve is dated after the as-of (shown
// before anything calls the engine).
import { formStyles } from '../../../../components/ui/formStyles';
import { dateProblem, partitionByDate } from '../../../../lib/dateCoherence';
import type { Curve } from '../../../../lib/types';

export interface DatedCurveChoices {
  /** Curves the as-of can use (dated on or before it; or undated when allowed). */
  usable: Curve[];
  /** Curves that cannot be used, each with the reason. */
  unusable: Array<{ curve: Curve; reason: string }>;
}

/** Why a curve cannot serve at `asOf` (null = it can). `asOfLabel` names the date ("the sheet's as-of", "today"). */
export function curveDateProblem(
  curve: Pick<Curve, 'reference_date'> | undefined,
  asOf: string | undefined,
  asOfLabel: string,
  opts: { requireDate?: boolean } = {},
): string | null {
  if (!curve) return null;
  return dateProblem(curve.reference_date, asOf, asOfLabel, opts);
}

/** Split curves by the date guard, each group in the given order (see lib/dateCoherence). */
export function partitionCurvesByDate(
  curves: Curve[],
  asOf: string | undefined,
  asOfLabel: string,
  opts: { requireDate?: boolean } = {},
): DatedCurveChoices {
  const { usable, unusable } = partitionByDate(curves, (c) => c.reference_date, asOf, asOfLabel, opts);
  return { usable, unusable: unusable.map(({ item, reason }) => ({ curve: item, reason })) };
}

const optionLabel = (c: Curve) => `${c.name} · ${c.currency}${c.reference_date ? ` · ${c.reference_date}` : ''}`;

export default function CurveSelect({
  label,
  curves,
  value,
  onChange,
  asOf,
  asOfLabel,
  emptyLabel = 'Select…',
  requireDate = false,
  testId,
  labelClassName = formStyles.label,
}: {
  label: string;
  curves: Curve[];
  value: string;
  onChange: (id: string) => void;
  asOf?: string;
  asOfLabel: string;
  emptyLabel?: string;
  requireDate?: boolean;
  testId: string;
  /** The label's classes (the equity steps use the fixed-height FIELD_LABEL). */
  labelClassName?: string;
}) {
  const { usable, unusable } = partitionCurvesByDate(curves, asOf, asOfLabel, { requireDate });
  const selected = curves.find((c) => c.id === value);
  const problem = curveDateProblem(selected, asOf, asOfLabel, { requireDate });
  return (
    <div>
      <label className={labelClassName} title={label}>{label}</label>
      <select className={formStyles.input} value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId}>
        <option value="">{emptyLabel}</option>
        {usable.map((c) => (
          <option key={c.id} value={c.id}>{optionLabel(c)}</option>
        ))}
        {unusable.length > 0 && (
          <optgroup label={asOf ? `Not usable at ${asOf}` : 'Not usable'}>
            {unusable.map(({ curve, reason }) => (
              <option key={curve.id} value={curve.id} disabled className="text-fg-disabled">
                {optionLabel(curve)} ({reason})
              </option>
            ))}
          </optgroup>
        )}
        {value && !selected && <option value={value}>{value} (not found)</option>}
      </select>
      {selected && problem && (
        <p className="text-[11px] text-warn mt-1" role="alert" data-testid={`${testId}-date-guard`}>
          Curve “{selected.name}” is {problem}: pick a curve dated on or before {asOf ?? 'the as-of'}.
        </p>
      )}
      {value && !selected && curves.length > 0 && (
        <p className="text-[11px] text-warn mt-1" data-testid={`${testId}-missing`}>
          The referenced curve {value} is not among your saved curves (deleted?): pick another.
        </p>
      )}
    </div>
  );
}
