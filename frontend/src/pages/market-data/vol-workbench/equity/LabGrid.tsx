// The Sheet lab's editable quote grid: windowed (only the rows in view are
// in the DOM, so a 14,000-line sheet stays responsive), one input per
// bid / ask, keyboard-first: ↑ / ↓ nudge the price by one tick (Shift: ten
// ticks), Enter / Shift+Enter commit and move to the next / previous row,
// Tab / Shift+Tab across, Escape reverts the cell. Changed cells and edited
// rows are highlighted; dropped rows stay visible, struck through.
import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { EDITABLE_FIELDS, isEdited, nudgeValue, type EditableField, type LabRow, type LabState } from './sheetLab';

const ROW_H = 28;
const FIELD_LABEL: Record<EditableField, string> = {
  call_bid: 'Call bid',
  call_ask: 'Call ask',
  put_bid: 'Put bid',
  put_ask: 'Put ask',
};

const show = (v: number | undefined) => (v === undefined ? '' : String(v));

/** "" → absent; a number → that number; anything else → null (rejected). */
export function parseCell(text: string): number | undefined | null {
  const t = text.trim();
  if (t === '') return undefined;
  const v = Number(t);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

function LabGridImpl({
  state,
  rows,
  height = 340,
  selectedId,
  onSelect,
  onCell,
  onNudge,
  onRowPreset,
  focusRow = null,
}: {
  state: LabState;
  /** The rows to show (already filtered), in order. */
  rows: LabRow[];
  height?: number;
  selectedId: number | null;
  onSelect: (id: number) => void;
  onCell: (id: number, field: EditableField, value: number | undefined) => void;
  /** ±ticks on a cell (the reducer applies the tick size). */
  onNudge: (id: number, field: EditableField, ticks: number) => void;
  onRowPreset: (id: number, preset: 'widen3' | 'cross') => void;
  /** Scroll to this row and focus its first editable cell (a new `n` asks again, e.g. a click on the surface). */
  focusRow?: { id: number; n: number } | null;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const scroller = useRef<HTMLDivElement | null>(null);
  const pendingFocus = useRef<{ row: number; col: number } | null>(null);
  const visible = Math.ceil(height / ROW_H) + 6;
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - 3);
  const end = Math.min(rows.length, start + visible);

  useEffect(() => {
    const p = pendingFocus.current;
    if (!p) return;
    const el = scroller.current?.querySelector<HTMLInputElement>(`input[data-cell="${p.row}:${p.col}"]`);
    if (el && document.activeElement !== el) {
      pendingFocus.current = null;
      el.focus();
      el.select();
    } else if (el) {
      pendingFocus.current = null;
    }
  });

  const moveTo = (row: number, col: number) => {
    if (row < 0 || row >= rows.length) return;
    pendingFocus.current = { row, col };
    const el = scroller.current;
    if (el) {
      const top = row * ROW_H;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + ROW_H > el.scrollTop + height) el.scrollTop = top + ROW_H - height;
      setScrollTop(el.scrollTop);
    }
    // Already rendered: focus now (the effect handles the scrolled case).
    const target = el?.querySelector<HTMLInputElement>(`input[data-cell="${row}:${col}"]`);
    if (target) {
      pendingFocus.current = null;
      target.focus();
      target.select();
    }
  };

  // A row picked elsewhere (the 3D surface): scroll to it and focus its first live cell.
  const handledFocus = useRef<number | null>(null);
  useEffect(() => {
    if (!focusRow || handledFocus.current === focusRow.n) return;
    const index = rows.findIndex((r) => r.id === focusRow.id);
    if (index < 0) return;
    handledFocus.current = focusRow.n;
    const el = scroller.current;
    if (el) {
      // The row near the top third of the view.
      el.scrollTop = Math.max(0, index * ROW_H - Math.floor(height / 3));
      setScrollTop(el.scrollTop);
    }
    pendingFocus.current = { row: index, col: 0 };
    const target = el?.querySelector<HTMLInputElement>(`input[data-cell="${index}:0"]`);
    if (target) {
      pendingFocus.current = null;
      target.focus();
      target.select();
    }
  }, [focusRow, rows, height]);

  const commit = (input: HTMLInputElement, row: LabRow, field: EditableField): boolean => {
    const parsed = parseCell(input.value);
    if (parsed === null) {
      input.setAttribute('aria-invalid', 'true');
      return false;
    }
    input.removeAttribute('aria-invalid');
    if (parsed !== row.line[field]) onCell(row.id, field, parsed);
    return true;
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>, index: number, col: number, row: LabRow, field: EditableField) => {
    const input = e.currentTarget;
    if (e.key === 'Escape') {
      input.value = show(row.line[field]);
      input.removeAttribute('aria-invalid');
      input.blur();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (commit(input, row, field)) moveTo(index + (e.shiftKey ? -1 : 1), col);
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      // A typed value first, then the nudge on top of it.
      if (!commit(input, row, field)) return;
      // The input remounts with its new value: keep the focus on this cell.
      const ticks = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1);
      const current = parseCell(input.value);
      if (nudgeValue(current ?? undefined, ticks) === (current ?? 0) && current !== undefined) return; // at 0 already
      pendingFocus.current = { row: index, col };
      onNudge(row.id, field, ticks);
    }
  };

  return (
    <div className="border border-line rounded-lg text-xs" data-testid="lab-grid" data-rows={rows.length}>
      <div className="flex bg-surface border-b border-line font-medium text-fg-secondary">
        <div className="px-2 py-1.5 w-24 shrink-0">Expiry</div>
        <div className="px-2 py-1.5 w-20 shrink-0">Strike</div>
        {EDITABLE_FIELDS.map((f) => <div key={f} className="px-2 py-1.5 flex-1 min-w-0">{FIELD_LABEL[f]}</div>)}
        <div className="px-2 py-1.5 w-36 shrink-0">What if</div>
      </div>
      <div
        ref={scroller}
        style={{ height: Math.min(height, Math.max(ROW_H, rows.length * ROW_H)), overflowY: 'auto' }}
        onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}
      >
        <div style={{ height: rows.length * ROW_H, position: 'relative' }}>
          {rows.slice(start, end).map((row, i) => {
            const index = start + i;
            const edited = isEdited(state, row);
            return (
              <div
                key={row.id}
                className={`flex items-center border-b border-line-subtle ${row.dropped ? 'line-through text-fg-disabled bg-surface' : edited ? 'bg-warn-tint text-warn' : ''} ${selectedId === row.id ? 'outline outline-1 outline-[#2563eb]' : ''}`}
                style={{ position: 'absolute', top: index * ROW_H, height: ROW_H, left: 0, right: 0 }}
                data-row={row.id}
                data-edited={edited ? 'yes' : 'no'}
                data-dropped={row.dropped ? 'yes' : 'no'}
                onClick={() => onSelect(row.id)}
              >
                <div className="px-2 w-24 shrink-0 tabular-nums">
                  {edited && <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-500 mr-1 align-middle" title="edited" />}
                  {row.line.expiry}
                </div>
                <div className="px-2 w-20 shrink-0 tabular-nums">{row.line.strike}</div>
                {EDITABLE_FIELDS.map((f, col) => {
                  const changed = row.line[f] !== state.original[row.id][f];
                  return (
                    <div key={f} className="px-1 flex-1 min-w-0">
                      <input
                        // Remounts only when its own value changes (an edit, an undo, a preset).
                        key={`${f}:${show(row.line[f])}`}
                        className={`w-full px-1 py-0.5 rounded border tabular-nums text-xs bg-surface-raised aria-[invalid=true]:border-red-500 ${changed ? 'border-warn-line bg-warn-tint font-semibold text-warn' : 'border-transparent hover:border-line-strong'}`}
                        defaultValue={show(row.line[f])}
                        disabled={row.dropped}
                        inputMode="decimal"
                        aria-label={`${FIELD_LABEL[f]} ${row.line.expiry} K ${row.line.strike}`}
                        title={changed ? `loaded: ${show(state.original[row.id][f]) || 'empty'}` : undefined}
                        data-cell={`${index}:${col}`}
                        data-testid={`lab-cell-${row.id}-${f}`}
                        data-changed={changed ? 'yes' : 'no'}
                        onFocus={() => onSelect(row.id)}
                        onBlur={(e) => {
                          if (!commit(e.currentTarget, row, f)) e.currentTarget.value = show(row.line[f]);
                        }}
                        onKeyDown={(e) => onKey(e, index, col, row, f)}
                      />
                    </div>
                  );
                })}
                <div className="px-2 w-36 shrink-0 flex gap-1">
                  <button type="button" className="text-[10px] px-1.5 py-0.5 border border-line-strong rounded bg-surface-raised hover:bg-surface-sunken disabled:opacity-40" disabled={row.dropped} onClick={() => onRowPreset(row.id, 'widen3')} data-testid={`lab-widen-${row.id}`} title="Each side's bid/ask spread ×3 around its mid">
                    spread ×3
                  </button>
                  <button type="button" className="text-[10px] px-1.5 py-0.5 border border-line-strong rounded bg-surface-raised hover:bg-surface-sunken disabled:opacity-40" disabled={row.dropped} onClick={() => onRowPreset(row.id, 'cross')} data-testid={`lab-cross-${row.id}`} title="Swap the call bid and ask (put when the call is one-sided)">
                    cross
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {rows.length === 0 && <div className="px-2 py-2 text-fg-disabled">No rows.</div>}
    </div>
  );
}

const LabGrid = memo(LabGridImpl);
export default LabGrid;
