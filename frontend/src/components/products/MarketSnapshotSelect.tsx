// "Market snapshot" in a product page's pricing context. With a snapshot
// chosen the price request carries `market_snapshot_id`: the API reads the
// curves and surfaces at the versions the snapshot pinned and the quote values
// it froze, so the same trade and snapshot give the same number. The As-Of is
// the snapshot's as-of date (locked), and the pre-flight date check uses it.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { marketSnapshots, type MarketSnapshotResponse } from '../../lib/api/portfolio';

/** The snapshot a result was priced with (shown as a chip on the result). */
export interface PricedSnapshot {
  id: string;
  name: string;
  as_of: string;
}

let cache: { at: number; rows: MarketSnapshotResponse[] } | null = null;

/** Frozen snapshots, newest as-of first; an API without snapshots gives an empty list. */
export async function loadFrozenSnapshots(force = false): Promise<MarketSnapshotResponse[]> {
  if (!force && cache && Date.now() - cache.at < 30_000) return cache.rows;
  const rows: MarketSnapshotResponse[] = [];
  for (let offset = 0; offset < 2_000; offset += 200) {
    const res = await marketSnapshots.list({ limit: 200, offset });
    // An API without snapshots (or a failed call) gives no choice; nothing is cached.
    if (!res.ok) return [];
    rows.push(...(res.data.items ?? []));
    if (!res.data.page?.has_more) break;
  }
  const frozen = rows
    .filter(s => s.status === 'frozen')
    .sort((a, b) => (a.as_of === b.as_of ? a.name.localeCompare(b.name) : a.as_of < b.as_of ? 1 : -1));
  cache = { at: Date.now(), rows: frozen };
  return frozen;
}

/** TEST-ONLY. */
export function __resetSnapshotCacheForTests(): void {
  cache = null;
}

export interface PricingSnapshot {
  /** The chosen snapshot (null = live market data). */
  snapshot: MarketSnapshotResponse | null;
  /** The As-Of to price on: the snapshot's date when one is chosen. */
  asOf: string;
  locked: boolean;
  /** Spread into the price request (both the inline and the by-reference arm). */
  requestFields: { market_snapshot_id?: string };
  /** Call when a price request is sent: the result card names this snapshot. */
  capture: () => void;
  /**
   * The price request with `market_snapshot_id` added (when a snapshot is
   * chosen), recording the snapshot for the result card. Works on both arms:
   * the inline envelope and the by-reference body.
   */
  withSnapshot: <T>(request: T) => T;
  /** The snapshot the shown result was priced with. */
  pricedSnapshot: PricedSnapshot | null;
  /** Wrap the page's As-Of setter: setting a date leaves the snapshot. */
  setAsOf: (set: (date: string) => void) => (date: string) => void;
  selectProps: MarketSnapshotSelectProps;
}

export function usePricingSnapshot(asOfDate: string, initialId?: string | null): PricingSnapshot {
  const [rows, setRows] = useState<MarketSnapshotResponse[] | null>(null);
  const [selectedId, setSelectedId] = useState(initialId ?? '');
  const [priced, setPriced] = useState<PricedSnapshot | null>(null);

  useEffect(() => {
    let live = true;
    loadFrozenSnapshots()
      .then(r => live && setRows(r))
      .catch(() => live && setRows([]));
    return () => {
      live = false;
    };
  }, []);

  const snapshot = (selectedId && rows?.find(s => s.id === selectedId)) || null;
  const asOf = snapshot?.as_of ?? asOfDate;
  const capture = useCallback(() => {
    setPriced(snapshot ? { id: snapshot.id, name: snapshot.name, as_of: snapshot.as_of } : null);
  }, [snapshot]);
  const withSnapshot = useCallback(
    <T,>(request: T): T => {
      capture();
      if (!snapshot || !request || typeof request !== 'object' || Array.isArray(request)) return request;
      return { ...(request as object), market_snapshot_id: snapshot.id } as T;
    },
    [capture, snapshot],
  );
  const setAsOf = useCallback(
    (set: (date: string) => void) => (date: string) => {
      setSelectedId('');
      set(date);
    },
    [],
  );
  return {
    snapshot,
    asOf,
    locked: !!snapshot,
    requestFields: snapshot ? { market_snapshot_id: snapshot.id } : {},
    capture,
    withSnapshot,
    pricedSnapshot: priced,
    setAsOf,
    selectProps: { snapshots: rows, value: selectedId, onChange: setSelectedId },
  };
}

export interface MarketSnapshotSelectProps {
  snapshots: MarketSnapshotResponse[] | null;
  value: string;
  onChange: (id: string) => void;
  id?: string;
}

const labelClass = 'mb-1.5 block text-xs font-medium text-fg-muted';
const selectClass =
  'w-full rounded-lg border border-line-strong bg-surface-sunken px-3 py-2 text-sm text-fg focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-60';

export default function MarketSnapshotSelect({ snapshots, value, onChange, id = 'pricing-snapshot' }: MarketSnapshotSelectProps) {
  const chosen = snapshots?.find(s => s.id === value);
  return (
    <div data-trade-edit-ignore>
      <label className={labelClass} htmlFor={id}>
        Market snapshot
      </label>
      <select id={id} value={value} onChange={e => onChange(e.target.value)} className={selectClass} disabled={snapshots === null} data-testid="pricing-snapshot">
        <option value="">Live market data</option>
        {(snapshots ?? []).map(s => (
          <option key={s.id} value={s.id}>
            {s.name} ({s.as_of})
          </option>
        ))}
      </select>
      <p className="mt-1 text-xs text-fg-muted">
        {chosen ? (
          <>
            Curves and surfaces at the pinned versions, quotes as frozen on {chosen.as_of}.{' '}
            <Link to={`/market-data/snapshots/${chosen.id}`} className="text-accent hover:underline">
              Open snapshot
            </Link>
          </>
        ) : snapshots && snapshots.length === 0 ? (
          <>
            No frozen snapshot yet.{' '}
            <Link to="/market-data/snapshots/new" className="text-accent hover:underline">
              New snapshot
            </Link>
          </>
        ) : (
          'Price on the live catalog, or on a frozen snapshot to reproduce a number.'
        )}
      </p>
    </div>
  );
}
