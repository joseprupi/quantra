// A frozen-snapshot picker for valuing a book: the snapshots that cover every
// position of the book come first and are marked; under the picker, the
// coverage of the chosen one ("covers all 1,000 positions" / "misses 2 market
// objects referenced by 350 positions: …"); and "Build a snapshot for this
// book now" (every market object at the workspace date, frozen, selected).
// The Value book and New P&L report dialogs use it, and show the API's typed
// 422 `snapshot_incomplete` with `SnapshotIncompletePanel`.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Field, inputClass } from '../ui/Field';
import Button from '../ui/Button';
import { loadFrozenSnapshots } from '../products/MarketSnapshotSelect';
import { unwrapResult } from '../../lib/api/apiError';
import type { MarketSnapshotResponse } from '../../lib/api/portfolio';
import {
  buildSnapshotForBook,
  coverageSentence,
  coveringSnapshotIds,
  getSnapshotCoverage,
  incompleteSentence,
  type SnapshotCoverage,
  type SnapshotIncomplete,
} from '../../lib/api/snapshotCoverage';
import { getAsOfDate } from '../../lib/asOfDate';
import ErrorBanner from '../ui/ErrorBanner';

export interface BookSnapshots {
  /** Frozen snapshots, newest as-of first (null while loading). */
  snapshots: MarketSnapshotResponse[] | null;
  /** Ids of the ones that cover the book (null while loading, or when the list could not be read). */
  covering: Set<string> | null;
  /** Why the covering list could not be read. */
  coveringError: unknown;
  /** Re-read both (after building a snapshot). */
  reload: () => Promise<MarketSnapshotResponse[]>;
}

/** Covering snapshots first (newest first), then the others. */
export function orderSnapshots(snapshots: MarketSnapshotResponse[], covering: Set<string> | null): MarketSnapshotResponse[] {
  if (!covering) return snapshots;
  return [...snapshots.filter(s => covering.has(s.id)), ...snapshots.filter(s => !covering.has(s.id))];
}

/** The default pick: the n-th newest covering snapshot (0 latest, 1 the one before), else the n-th newest. */
export function defaultSnapshotId(snapshots: MarketSnapshotResponse[], covering: Set<string> | null, nth = 0): string {
  const pool = covering ? snapshots.filter(s => covering.has(s.id)) : [];
  const from = pool.length > nth ? pool : snapshots;
  return from[Math.min(nth, from.length - 1)]?.id ?? '';
}

export function useBookSnapshots(bookId: string | null | undefined): BookSnapshots {
  const [snapshots, setSnapshots] = useState<MarketSnapshotResponse[] | null>(null);
  const [covering, setCovering] = useState<Set<string> | null>(null);
  const [coveringError, setCoveringError] = useState<unknown>(null);
  const load = useCallback(
    async (force: boolean) => {
      const [rows, listed] = await Promise.all([loadFrozenSnapshots(force).catch(() => []), bookId ? coveringSnapshotIds(bookId).catch(err => err) : Promise.resolve(null)]);
      setSnapshots(rows);
      if (listed && typeof listed === 'object' && 'ok' in listed) {
        setCovering(listed.ok ? listed.data : null);
        setCoveringError(listed.ok ? null : listed);
      } else {
        setCovering(null);
        setCoveringError(listed);
      }
      return rows;
    },
    [bookId],
  );
  useEffect(() => {
    setSnapshots(null);
    setCovering(null);
    setCoveringError(null);
    void load(false);
  }, [load]);
  const reload = useCallback(() => load(true), [load]);
  return { snapshots, covering, coveringError, reload };
}

/** Build a scope-all snapshot (at `asOf`, default the workspace date), re-read the list, and hand back the new id. */
export function useBuildBookSnapshot(bookName: string, data: BookSnapshots, onBuilt: (id: string) => void) {
  const [building, setBuilding] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const build = useCallback(async (asOf?: string) => {
    setBuilding(true);
    setError(null);
    try {
      const snap = unwrapResult(await buildSnapshotForBook(bookName, asOf || getAsOfDate()));
      await data.reload();
      onBuilt(snap.id);
      return snap.id;
    } catch (err) {
      setError(err);
      return null;
    } finally {
      setBuilding(false);
    }
  }, [bookName, data, onBuilt]);
  return { build, building, error };
}

export interface CoverageSnapshotPickerProps {
  bookId: string;
  bookName: string;
  data: BookSnapshots;
  value: string;
  onChange: (id: string) => void;
  /** The coverage of the chosen snapshot (null while it is read, or when it could not be). */
  onCoverage?: (coverage: SnapshotCoverage | null) => void;
  /** Coverage of the book alone (false) or with the books below it (default). */
  includeSubBooks?: boolean;
  label?: string;
  id: string;
  testId: string;
  hint?: string;
  /** Mark this option (e.g. "· latest"). */
  markLatest?: boolean;
  /** Change it to read the coverage again (after the API refused the snapshot). */
  recheckKey?: unknown;
}

export default function CoverageSnapshotPicker({
  bookId,
  bookName,
  data,
  value,
  onChange,
  onCoverage,
  includeSubBooks = true,
  label = 'Market snapshot',
  id,
  testId,
  hint,
  markLatest = true,
  recheckKey,
}: CoverageSnapshotPickerProps) {
  const [coverage, setCoverage] = useState<SnapshotCoverage | null>(null);
  const [coverageError, setCoverageError] = useState<unknown>(null);
  const [checking, setChecking] = useState(false);
  const { build, building, error: buildError } = useBuildBookSnapshot(bookName, data, onChange);
  const onCoverageRef = useRef(onCoverage);
  onCoverageRef.current = onCoverage;

  useEffect(() => {
    let live = true;
    setCoverage(null);
    setCoverageError(null);
    onCoverageRef.current?.(null);
    if (!value || !bookId) return;
    setChecking(true);
    getSnapshotCoverage(value, bookId, includeSubBooks)
      .then(res => {
        if (!live) return;
        const c = unwrapResult(res);
        setCoverage(c);
        onCoverageRef.current?.(c);
      })
      .catch(err => live && setCoverageError(err))
      .finally(() => live && setChecking(false));
    return () => {
      live = false;
    };
  }, [value, bookId, includeSubBooks, onCoverageRef, recheckKey]);

  const ordered = orderSnapshots(data.snapshots ?? [], data.covering);
  const chosen = ordered.find(s => s.id === value) ?? null;
  const latestId = data.snapshots?.[0]?.id;
  const state = checking ? 'checking' : coverage ? String(coverage.complete) : coverageError ? 'error' : 'none';
  return (
    <div className="space-y-1.5" data-testid={`${testId}-picker`}>
      <Field label={label} htmlFor={id} hint={hint ?? (chosen ? `As of ${chosen.as_of}. Curves and surfaces at the pinned versions, quotes as frozen.` : undefined)}>
        <select id={id} value={value} onChange={e => onChange(e.target.value)} disabled={data.snapshots === null || ordered.length === 0} className={inputClass} data-testid={testId}>
          {data.snapshots === null ? <option value="">Loading snapshots…</option> : null}
          {data.snapshots?.length === 0 ? <option value="">No frozen snapshot</option> : null}
          {ordered.map(s => (
            <option key={s.id} value={s.id}>
              {s.name} ({s.as_of}){data.covering?.has(s.id) ? ' · covers the book' : data.covering ? ' · incomplete' : ''}
              {markLatest && s.id === latestId ? ' · latest' : ''}
            </option>
          ))}
        </select>
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <p className={coverage ? (coverage.complete ? 'text-ok' : 'text-warn') : coverageError ? 'text-error' : 'text-fg-muted'} data-testid={`${testId}-coverage`} data-complete={state}>
          {checking
            ? 'Checking what the snapshot holds…'
            : coverage
              ? coverageSentence(coverage)
              : coverageError
                ? 'Could not check what the snapshot holds; the run checks it again when queued.'
                : ''}
        </p>
        {data.snapshots !== null && !checking && (!coverage || !coverage.complete) ? (
          <button type="button" className="text-accent hover:underline disabled:opacity-50" onClick={() => void build()} disabled={building} data-testid={`${testId}-build`}>
            {building ? 'Building the snapshot…' : `Build a snapshot for this book now (${getAsOfDate()})`}
          </button>
        ) : null}
      </div>
      {buildError ? <ErrorBanner error={buildError} title="Could not build the snapshot" /> : null}
    </div>
  );
}

/**
 * The API's 422 `snapshot_incomplete`: what the snapshot misses, how many
 * positions read it, the hint, and the two ways on: value anyway (those
 * positions are not valued) or build a snapshot of
 * every market object at the workspace date.
 */
export function SnapshotIncompletePanel({
  refusal,
  onPartial,
  partialLabel,
  onBuild,
  buildAsOf,
  building,
  busy,
  testId,
}: {
  refusal: SnapshotIncomplete;
  onPartial: () => void;
  partialLabel: string;
  onBuild: () => void;
  /** The date the build uses (the refused snapshot's). */
  buildAsOf: string;
  building: boolean;
  busy?: boolean;
  testId: string;
}) {
  const shown = refusal.missing.slice(0, 8);
  return (
    <div className="space-y-2 rounded-lg border border-warn-line bg-warn-tint px-3 py-3 text-xs text-fg" role="alert" data-testid={testId}>
      <p className="font-medium">
        <span data-testid={`${testId}-summary`}>{incompleteSentence(refusal)}</span>
      </p>
      {shown.length ? (
        <ul className="space-y-0.5" data-testid={`${testId}-items`}>
          {shown.map(m => (
            <li key={`${m.kind}:${m.id}`} className="flex flex-wrap gap-x-2" data-testid={`${testId}-item`}>
              <span className="text-fg">{m.name || m.id.slice(0, 8)}</span>
              <span className="text-fg-muted">{m.kind.replace(/_/g, ' ')}</span>
              <span className="tabular-nums text-fg-secondary">
                used by {m.positions.toLocaleString('en-US')} {m.positions === 1 ? 'position' : 'positions'}
              </span>
            </li>
          ))}
          {refusal.missing.length > shown.length ? <li className="text-fg-muted">and {(refusal.missing.length - shown.length).toLocaleString('en-US')} more</li> : null}
        </ul>
      ) : null}
      {refusal.hint ? (
        <p className="text-fg-secondary" data-testid={`${testId}-hint`}>
          {refusal.hint}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2 pt-1">
        <Button size="sm" variant="primary" onClick={onBuild} disabled={building || busy} data-testid={`${testId}-build`}>
          {building ? 'Building the snapshot…' : `Build a snapshot for this book now (${buildAsOf})`}
        </Button>
        <Button size="sm" onClick={onPartial} disabled={building || busy} data-testid={`${testId}-partial`}>
          {partialLabel}
        </Button>
      </div>
    </div>
  );
}
