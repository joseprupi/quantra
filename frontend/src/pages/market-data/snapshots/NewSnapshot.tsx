// New snapshot: a name, the as-of date, and what goes in: every live market
// object (scope all) or the objects picked from the lists. The API pins each
// object at its current version, resolves the quote values they reference at
// the as-of date and freezes the snapshot; the page then opens it.
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Button from '../../../components/ui/Button';
import BackLink from '../../../components/ui/BackLink';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import { Card, Field, inputClass } from '../../../components/ui/Field';
import PageShell from '../../../components/ui/PageShell';
import { getAsOfDate } from '../../../lib/asOfDate';
import { unwrapResult } from '../../../lib/api/apiError';
import { SNAPSHOT_ITEM_KINDS, marketSnapshots, type MarketSnapshotCreate, type SnapshotItemKind } from '../../../lib/api/portfolio';
import { MARKET_OBJECT_KINDS, listAllMarketObjects, type MarketObjectRow } from '../../../lib/portfolio/marketObjects';

const keyOf = (r: { kind: string; id: string }) => `${r.kind}:${r.id}`;

export interface NewSnapshotProps {
  /** Test seam (default: every market-object table). */
  loadObjects?: (kinds: SnapshotItemKind[]) => Promise<{ rows: MarketObjectRow[]; failed: SnapshotItemKind[] }>;
}

export function snapshotCreateBody(input: {
  name: string;
  asOf: string;
  note: string;
  scope: 'all' | 'pick';
  picked: MarketObjectRow[];
}): MarketSnapshotCreate {
  const base = { name: input.name.trim(), as_of: input.asOf, ...(input.note.trim() ? { note: input.note.trim() } : {}) };
  return input.scope === 'all'
    ? { ...base, scope: 'all' }
    : { ...base, items: input.picked.map(r => ({ kind: r.kind, id: r.id, ...(typeof r.version === 'number' ? { version: r.version } : {}) })) };
}

export default function NewSnapshot({ loadObjects = listAllMarketObjects }: NewSnapshotProps) {
  const navigate = useNavigate();
  const [asOf, setAsOf] = useState(getAsOfDate());
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [note, setNote] = useState('');
  const [scope, setScope] = useState<'all' | 'pick'>('all');
  const [objects, setObjects] = useState<MarketObjectRow[] | null>(null);
  const [failed, setFailed] = useState<SnapshotItemKind[]>([]);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [kind, setKind] = useState<SnapshotItemKind | 'all'>('all');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const effectiveName = nameTouched ? name : `Snapshot ${asOf}`;

  useEffect(() => {
    if (scope !== 'pick' || objects !== null) return;
    let live = true;
    loadObjects(SNAPSHOT_ITEM_KINDS)
      .then(r => {
        if (!live) return;
        setObjects(r.rows);
        setFailed(r.failed);
      })
      .catch(err => {
        if (!live) return;
        setLoadError(err);
        setObjects([]);
      });
    return () => {
      live = false;
    };
  }, [scope, objects, loadObjects]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (objects ?? []).filter(r => (kind === 'all' || r.kind === kind) && (!q || r.name.toLowerCase().includes(q)));
  }, [objects, kind, query]);
  const groups = SNAPSHOT_ITEM_KINDS.map(k => ({ kind: k, rows: shown.filter(r => r.kind === k) })).filter(g => g.rows.length > 0);
  const pickedRows = (objects ?? []).filter(r => picked.has(keyOf(r)));
  const lateRows = pickedRows.filter(r => r.date && r.date > asOf);

  const blocker = !effectiveName.trim()
    ? 'Enter a name.'
    : !/^\d{4}-\d{2}-\d{2}$/.test(asOf)
      ? 'Choose the as-of date.'
      : scope === 'pick' && pickedRows.length === 0
        ? 'Pick at least one market object.'
        : null;

  const create = async () => {
    if (blocker) return;
    setBusy(true);
    setError(null);
    try {
      const saved = unwrapResult(await marketSnapshots.create(snapshotCreateBody({ name: effectiveName, asOf, note, scope, picked: pickedRows })));
      navigate(`/market-data/snapshots/${saved.id}`, { state: { built: true } });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (r: MarketObjectRow) =>
    setPicked(prev => {
      const next = new Set(prev);
      if (next.has(keyOf(r))) next.delete(keyOf(r));
      else next.add(keyOf(r));
      return next;
    });

  return (
    <PageShell title="New snapshot">
      <BackLink to="/market-data/snapshots" label="Snapshots" />
      <h1 className="mb-1 mt-2 text-2xl font-semibold text-fg">New snapshot</h1>
      <p className="mb-6 text-sm text-fg-muted">
        Pins market objects at their current versions and stores the quote values they read on the as-of date. A snapshot is frozen once built.
      </p>
      {error ? <ErrorBanner error={error} thing="snapshot" title="Could not build the snapshot" /> : null}
      <div className="space-y-6">
        <Card title="Snapshot">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="snapshot-name" required>
              <input
                id="snapshot-name"
                value={effectiveName}
                onChange={e => {
                  setNameTouched(true);
                  setName(e.target.value);
                }}
                className={inputClass}
                data-testid="snapshot-name"
              />
            </Field>
            <Field label="As-of date" htmlFor="snapshot-asof" required hint="Quote values are read on this date.">
              <input id="snapshot-asof" type="date" value={asOf} onChange={e => setAsOf(e.target.value)} className={inputClass} data-testid="snapshot-asof" />
            </Field>
            <Field label="Note" htmlFor="snapshot-note" className="sm:col-span-2">
              <input id="snapshot-note" value={note} onChange={e => setNote(e.target.value)} className={inputClass} placeholder="Why this snapshot exists" />
            </Field>
          </div>
        </Card>
        <Card title="What goes in">
          <fieldset className="space-y-2 text-sm text-fg-secondary">
            <legend className="sr-only">Scope</legend>
            <label className="flex items-start gap-2">
              <input type="radio" name="snapshot-scope" checked={scope === 'all'} onChange={() => setScope('all')} className="mt-0.5" data-testid="snapshot-scope-all" />
              <span>
                <span className="font-medium text-fg">Every market object</span> you have: curves, curve sets, vol surfaces, credit curves, indices, swaption models, commodity curves and
                spot prices, FX spots, each at its current version.
              </span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name="snapshot-scope" checked={scope === 'pick'} onChange={() => setScope('pick')} className="mt-0.5" data-testid="snapshot-scope-pick" />
              <span>
                <span className="font-medium text-fg">Pick objects</span> from the lists below.
              </span>
            </label>
          </fieldset>
          {scope === 'pick' ? (
            <div className="mt-4">
              {loadError ? <ErrorBanner error={loadError} title="Could not load the market objects" /> : null}
              {failed.length ? (
                <p className="mb-2 text-xs text-warn" role="alert">
                  Could not list {failed.map(k => MARKET_OBJECT_KINDS[k].plural.toLowerCase()).join(', ')}.
                </p>
              ) : null}
              <div className="mb-3 grid gap-3 sm:grid-cols-[14rem_1fr]">
                <select value={kind} onChange={e => setKind(e.target.value as SnapshotItemKind | 'all')} className={inputClass} aria-label="Kind">
                  <option value="all">All kinds</option>
                  {SNAPSHOT_ITEM_KINDS.map(k => (
                    <option key={k} value={k}>
                      {MARKET_OBJECT_KINDS[k].plural}
                    </option>
                  ))}
                </select>
                <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search market objects" aria-label="Search market objects" className={inputClass} />
              </div>
              {objects === null ? (
                <p className="text-sm text-fg-muted" role="status">
                  Loading market objects…
                </p>
              ) : groups.length === 0 ? (
                <p className="text-sm text-fg-muted">No market object matches.</p>
              ) : (
                <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-line">
                  {groups.map(g => (
                    <div key={g.kind}>
                      <p className="sticky top-0 flex items-center justify-between bg-surface-sunken px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-fg-muted">
                        {MARKET_OBJECT_KINDS[g.kind].plural}
                        <button
                          type="button"
                          className="normal-case text-accent hover:underline"
                          onClick={() =>
                            setPicked(prev => {
                              const next = new Set(prev);
                              const all = g.rows.every(r => next.has(keyOf(r)));
                              for (const r of g.rows) {
                                if (all) next.delete(keyOf(r));
                                else next.add(keyOf(r));
                              }
                              return next;
                            })
                          }
                        >
                          {g.rows.every(r => picked.has(keyOf(r))) ? 'Clear' : 'Pick all'}
                        </button>
                      </p>
                      <ul>
                        {g.rows.map(r => (
                          <li key={keyOf(r)} className="border-t border-line-subtle">
                            <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 hover:bg-surface-hover">
                              <input type="checkbox" checked={picked.has(keyOf(r))} onChange={() => toggle(r)} data-testid="snapshot-pick" data-object-name={r.name} />
                              <span className="min-w-0 flex-1 truncate text-fg">{r.name}</span>
                              {r.date ? <span className={`text-xs ${r.date > asOf ? 'text-warn' : 'text-fg-muted'}`}>{r.date}</span> : null}
                              {typeof r.version === 'number' ? <span className="text-xs text-fg-muted">v{r.version}</span> : null}
                            </label>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
              <p className="mt-2 text-xs text-fg-muted" data-testid="snapshot-picked-count">
                {pickedRows.length} picked
              </p>
              {lateRows.length ? (
                <p className="mt-1 text-xs text-warn" role="alert">
                  Dated after the as-of {asOf}: {lateRows.map(r => `“${r.name}” (${r.date})`).join(', ')}. Products priced with this snapshot will refuse these.
                </p>
              ) : null}
            </div>
          ) : null}
        </Card>
        <div className="flex items-center gap-3">
          <Button variant="primary" onClick={() => void create()} disabled={busy || !!blocker} data-testid="snapshot-create">
            {busy ? 'Building…' : 'Build and freeze'}
          </Button>
          <Link to="/market-data/snapshots" className="text-sm text-fg-secondary hover:text-fg">
            Cancel
          </Link>
          {blocker ? <span className="text-xs text-fg-muted">{blocker}</span> : null}
        </div>
      </div>
    </PageShell>
  );
}
