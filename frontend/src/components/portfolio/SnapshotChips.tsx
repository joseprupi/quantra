import { Link } from 'react-router-dom';
import type { SnapshotSource, SnapshotStatus } from '../../lib/api/portfolio';

const STATUS_CLASS: Record<SnapshotStatus, string> = {
  frozen: 'border-info-line bg-info-tint text-info',
  building: 'border-warn-line bg-warn-tint text-warn',
};

/** "frozen" / "building" chip of a market snapshot. */
export function SnapshotStatusChip({ status }: { status: SnapshotStatus | string }) {
  const cls = STATUS_CLASS[status as SnapshotStatus] ?? 'border-line bg-surface-sunken text-fg-secondary';
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium ${cls}`} data-testid="snapshot-status">
      {status === 'frozen' ? 'Frozen' : status === 'building' ? 'Building' : status}
    </span>
  );
}

export function snapshotSourceLabel(source: SnapshotSource | string): string {
  return source === 'auto_eod' ? 'End of day (automatic)' : source === 'manual' ? 'Manual' : source;
}

/** A snapshot named on a result: chip + link to its detail page. */
export function SnapshotLinkChip({ id, name, asOf }: { id: string; name?: string | null; asOf?: string | null }) {
  return (
    <Link
      to={`/market-data/snapshots/${encodeURIComponent(id)}`}
      className="inline-flex items-center gap-1 rounded border border-info-line bg-info-tint px-1.5 py-0.5 text-[11px] font-medium text-info hover:underline"
      data-testid="result-snapshot-chip"
      title="Priced on the pinned market objects and quote values of this snapshot"
    >
      Snapshot: {name || id.slice(0, 8)}
      {asOf ? <span className="font-normal">({asOf})</span> : null}
    </Link>
  );
}
