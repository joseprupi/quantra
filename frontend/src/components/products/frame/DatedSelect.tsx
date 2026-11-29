// A market reference picker with dates: entries dated on or before the As-Of
// are listed first; entries dated after it come last, greyed, with the reason
// (still selectable: the pre-flight then offers to move the As-Of). The same
// rule as the curve pickers (`CurveSetSelector`).
import { partitionByDate, withDate } from '../../../lib/dateCoherence';
import { inputClass } from './layout';

export interface DatedOption {
  id: string;
  label: string;
  /** ISO date of the entity (reference / as-of date); none = undated. */
  date?: string | null;
}

export default function DatedSelect({
  id,
  value,
  options,
  onChange,
  asOf,
  placeholder = 'Select…',
  testId,
  disabled,
  exactDate = false,
}: {
  id?: string;
  value: string;
  options: DatedOption[];
  onChange: (id: string) => void;
  asOf?: string;
  placeholder?: string;
  testId?: string;
  disabled?: boolean;
  /** The entity prices only on its own date (commodity curves, spot prices): any other date is greyed. */
  exactDate?: boolean;
}) {
  const choices = exactDate
    ? {
        usable: options.filter(o => !o.date || !asOf || o.date === asOf),
        unusable: options.filter(o => o.date && asOf && o.date !== asOf).map(item => ({ item, reason: `prices only on ${item.date}` })),
      }
    : partitionByDate(options, o => o.date, asOf, 'the As-Of');
  const known = options.some(o => o.id === value);
  return (
    <select id={id} value={value} onChange={e => onChange(e.target.value)} className={inputClass} data-testid={testId} disabled={disabled}>
      <option value="">{placeholder}</option>
      {value && !known ? <option value={value}>{value}</option> : null}
      {choices.usable.map(o => (
        <option key={o.id} value={o.id}>
          {withDate(o.label, o.date)}
        </option>
      ))}
      {choices.unusable.map(({ item: o, reason }) => (
        <option key={o.id} value={o.id} className="text-fg-disabled">
          {withDate(o.label, o.date)} ({reason})
        </option>
      ))}
    </select>
  );
}
