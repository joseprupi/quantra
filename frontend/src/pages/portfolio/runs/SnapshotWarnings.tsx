// The run's snapshot warnings (`RunResponse.snapshot_warnings`): market data
// in the snapshot dated after the snapshot's own date, which can make trades
// reading it be refused. One plain sentence per object from the structured
// cause; the code only with "Show technical details".
import { useState } from 'react';
import type { components } from '../../../lib/api/_generated/orchestrator';
import { plainCause } from '../../../lib/portfolio/plainReasons';

type SnapshotWarning = components['schemas']['SnapshotWarning'];

const SHOWN = 5;

export function snapshotWarningText(w: SnapshotWarning): string {
  const fromCause = plainCause(w.cause ?? { type: 'snapshot_item_after_as_of', object_kind: w.kind, object_id: w.id, object_name: w.name, field: w.field, date: w.date, as_of: w.as_of });
  return fromCause?.text ?? `Market data in the snapshot is dated ${w.date}, after the snapshot's date ${w.as_of}.`;
}

export default function SnapshotWarnings({ warnings, technical }: { warnings: SnapshotWarning[] | null | undefined; technical: boolean }) {
  const [all, setAll] = useState(false);
  const list = warnings ?? [];
  if (list.length === 0) return null;
  const shown = all ? list : list.slice(0, SHOWN);
  return (
    <section role="status" className="mb-5 rounded-lg border border-warn-line bg-warn-tint px-4 py-3 text-sm text-warn" data-testid="run-snapshot-warnings">
      <p className="font-medium">
        The snapshot holds {list.length === 1 ? 'one market object' : `${list.length.toLocaleString('en-US')} market objects`} dated after its own date: trades that read them can be refused.
      </p>
      <ul className="mt-2 list-disc space-y-0.5 pl-5">
        {shown.map((w, i) => (
          <li key={`${w.id}:${w.field}:${i}`} data-testid="run-snapshot-warning">
            {snapshotWarningText(w)}
            {technical ? <span className="ml-1 font-mono text-[11px] text-fg-muted">{w.code}</span> : null}
          </li>
        ))}
      </ul>
      {list.length > SHOWN ? (
        <button type="button" className="mt-1 text-xs underline" onClick={() => setAll(v => !v)} data-testid="run-snapshot-warnings-toggle">
          {all ? 'Show fewer' : `Show all ${list.length.toLocaleString('en-US')}`}
        </button>
      ) : null}
    </section>
  );
}
