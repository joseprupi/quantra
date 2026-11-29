import { bpToStrike, strikeToBp } from '../helpers';
import { normalizeStrikeGrid } from '../format';

export default function StrikeGridEditor({
  strikes,
  setStrikes,
  newStrike,
  setNewStrike,
  displayUnit = 'rate',
}: {
  strikes: number[];
  setStrikes: (values: number[]) => void;
  newStrike: number;
  setNewStrike: (v: number) => void;
  /** 'rate' shows/accepts rate decimals (0.005); 'bp' shows/accepts basis
   * points (50). Stored values are ALWAYS rate decimals; 'bp' only changes
   * the display/entry unit. */
  displayUnit?: 'rate' | 'bp';
}) {
  const toDisplay = (s: number) => (displayUnit === 'bp' ? strikeToBp(s) : Number(s.toFixed(8)));
  const fromDisplay = (v: number) => (displayUnit === 'bp' ? bpToStrike(v) : v);
  const add = () => {
    if (!Number.isFinite(newStrike)) return;
    setStrikes(normalizeStrikeGrid([...strikes, fromDisplay(newStrike)]));
  };
  const update = (idx: number, v: number) => {
    const next = [...strikes];
    next[idx] = fromDisplay(v);
    setStrikes(normalizeStrikeGrid(next));
  };
  const remove = (idx: number) => setStrikes(strikes.filter((_, i) => i !== idx));

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-3 gap-2">
        <input type="number" step={displayUnit === 'bp' ? '1' : '0.0001'} aria-label={displayUnit === 'bp' ? 'New strike spread (bp)' : 'New strike'} className="w-full px-3 py-2 bg-surface-raised border border-line-strong rounded-lg text-sm" value={newStrike} onChange={e => setNewStrike(Number(e.target.value) || 0)} />
        <button type="button" className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken col-span-2" onClick={add}>Add Strike</button>
      </div>
      <div className="space-y-1 max-h-28 overflow-auto border border-line rounded-lg p-2 bg-surface">
        {strikes.map((s, i) => (
          <div key={`${s}-${i}`} className="grid grid-cols-3 gap-2 items-center">
            <input type="number" step={displayUnit === 'bp' ? '1' : '0.0001'} className="col-span-2 w-full px-2 py-1 bg-surface-raised border border-line-strong rounded text-xs font-mono" value={toDisplay(s)} onChange={e => update(i, Number(e.target.value))} />
            <button type="button" className="p-1 text-fg-muted hover:text-error hover:bg-error-tint rounded justify-self-start" onClick={() => remove(i)} title="Remove">
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </button>
          </div>
        ))}
        {strikes.length === 0 && <div className="text-xs text-fg-disabled">No strikes</div>}
      </div>
    </div>
  );
}
