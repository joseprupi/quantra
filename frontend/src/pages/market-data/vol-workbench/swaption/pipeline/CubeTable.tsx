// The quote cube as a table (one row per expiry × tenor, one column per
// strike), every cell editable: typing a vol changes the working cube (the
// cube lab: edit a node, then fit again in step 2). Vols in the cube's unit.
import { useState } from 'react';
import { VOL_UNIT_LABEL, VOL_UNIT_SCALE, parseVol, periodText, strikeText, withVol, type SwaptionCube, type VolUnit } from '../cube/cube';

export default function CubeTable({
  cube,
  unit,
  onEdit,
  editedNodes,
}: {
  cube: SwaptionCube;
  unit: VolUnit;
  /** A cell edit: the new cube (null value = cleared). */
  onEdit?: (next: SwaptionCube, node: string) => void;
  /** Nodes edited since the cube was loaded ("i|j|k"). */
  editedNodes?: Set<string>;
}) {
  const [draft, setDraft] = useState<{ key: string; text: string } | null>(null);
  const show = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(+(v * VOL_UNIT_SCALE[unit]).toPrecision(8)));
  const commit = (i: number, j: number, k: number, text: string) => {
    setDraft(null);
    if (!onEdit) return;
    const v = parseVol(text, unit);
    const cur = cube.vols[i]?.[j]?.[k] ?? null;
    if (v === cur || (text.trim() !== '' && v === null)) return;
    onEdit(withVol(cube, i, j, k, v), `${i}|${j}|${k}`);
  };
  return (
    <div className="overflow-x-auto border border-line rounded-lg max-h-[420px]" data-testid="sw-cube-table" data-rows={cube.expiries.length * cube.tenors.length} data-strikes={cube.strikes.length}>
      <table className="text-xs tabular-nums">
        <thead className="bg-surface text-fg-secondary sticky top-0">
          <tr>
            <th className="px-2 py-1 text-left font-medium">Expiry</th>
            <th className="px-2 py-1 text-left font-medium">Tenor</th>
            {cube.strikes.map((k) => <th key={k} className="px-2 py-1 text-right font-medium">{strikeText(k, cube.strike_kind)}</th>)}
          </tr>
        </thead>
        <tbody>
          {cube.expiries.map((e, i) => cube.tenors.map((t, j) => (
            <tr key={`${i}-${j}`} className="border-t border-line-subtle">
              <td className="px-2 py-0.5">{periodText(e)}</td>
              <td className="px-2 py-0.5">{periodText(t)}</td>
              {cube.strikes.map((_, k) => {
                const key = `${i}|${j}|${k}`;
                const v = cube.vols[i]?.[j]?.[k];
                const edited = editedNodes?.has(key);
                return (
                  <td key={k} className="px-1 py-0.5">
                    <input
                      className={`w-20 text-right border rounded px-1 py-0.5 bg-surface-raised ${edited ? 'border-warn text-warn' : 'border-line'} ${v === null || v === undefined ? 'bg-warn-tint' : ''}`}
                      value={draft?.key === key ? draft.text : show(v)}
                      onChange={(ev) => setDraft({ key, text: ev.target.value })}
                      onBlur={(ev) => commit(i, j, k, ev.target.value)}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Enter') (ev.target as HTMLInputElement).blur();
                      }}
                      readOnly={!onEdit}
                      aria-label={`Vol ${periodText(e)} × ${periodText(t)} at ${strikeText(cube.strikes[k], cube.strike_kind)} (${VOL_UNIT_LABEL[unit]})`}
                      data-testid={`sw-cube-cell-${i}-${j}-${k}`}
                    />
                  </td>
                );
              })}
            </tr>
          )))}
        </tbody>
      </table>
    </div>
  );
}
