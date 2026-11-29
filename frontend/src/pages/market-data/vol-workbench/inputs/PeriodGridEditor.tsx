import type { TimeUnit } from '../../../../lib/types';
import { PERIOD_UNITS } from '../constants';
import { periodLabel, periodToYears } from '../format';
import type { Period } from '../types';

export default function PeriodGridEditor({
  rows,
  setRows,
  newN,
  setNewN,
  newUnit,
  setNewUnit,
}: {
  rows: Period[];
  setRows: (rows: Period[]) => void;
  newN: number;
  setNewN: (n: number) => void;
  newUnit: TimeUnit;
  setNewUnit: (u: TimeUnit) => void;
}) {
  const add = () => {
    if (!Number.isFinite(newN) || newN <= 0) return;
    const next = [...rows, { n: Math.floor(newN), unit: newUnit }];
    const uniq = Array.from(new Map(next.map(p => [`${p.n}-${p.unit}`, p])).values());
    uniq.sort((a, b) => periodToYears(a) - periodToYears(b));
    setRows(uniq);
  };
  const remove = (idx: number) => setRows(rows.filter((_, i) => i !== idx));

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-3 gap-2">
        <input type="number" min={1} className="w-full px-3 py-2 bg-surface-raised border border-line-strong rounded-lg text-sm" value={newN} onChange={e => setNewN(Number(e.target.value) || 1)} />
        <select className="w-full px-3 py-2 bg-surface-raised border border-line-strong rounded-lg text-sm" value={newUnit} onChange={e => setNewUnit(e.target.value as TimeUnit)}>
          {PERIOD_UNITS.map(u => <option key={u} value={u}>{u}</option>)}
        </select>
        <button type="button" onClick={add} className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken">Add</button>
      </div>
      <div className="space-y-1 max-h-28 overflow-auto border border-line rounded-lg p-2 bg-surface">
        {rows.map((p, i) => (
          <div key={`${p.n}-${p.unit}-${i}`} className="flex items-center justify-between text-xs">
            <span className="font-mono">{periodLabel(p)}</span>
            <button type="button" className="p-1 text-fg-muted hover:text-error hover:bg-error-tint rounded" onClick={() => remove(i)} title="Remove">
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </button>
          </div>
        ))}
        {rows.length === 0 && <div className="text-xs text-fg-disabled">No rows</div>}
      </div>
    </div>
  );
}
