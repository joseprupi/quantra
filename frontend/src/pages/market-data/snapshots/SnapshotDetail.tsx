// One market snapshot on the shared entity frame: name and note are the only
// editable fields (a frozen snapshot is immutable otherwise), History, Delete.
// The page shows the as-of date, status, source and counts, the pinned items
// (kind, name with a link to the object, version) and the frozen quote values
// (paged, searchable). "Refreeze" rebuilds the quote values at the same as-of.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { EntityEditorShell, useEntityEditor, type EntityAdapter } from '../../../components/entity';
import { SnapshotStatusChip, snapshotSourceLabel } from '../../../components/portfolio/SnapshotChips';
import Button from '../../../components/ui/Button';
import { useConfirmDialog } from '../../../components/ui/ConfirmDialog';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import { Card, Field, inputClass } from '../../../components/ui/Field';
import Notice from '../../../components/ui/Notice';
import { unwrapResult } from '../../../lib/api/apiError';
import {
  MARKET_SNAPSHOTS_PATH,
  itemCount,
  listSnapshotItems,
  listSnapshotQuotes,
  marketSnapshots,
  quoteCount,
  refreezeSnapshot,
  type MarketSnapshotResponse,
  type SnapshotItem,
  type SnapshotItemKind,
  type SnapshotQuote,
  type SnapshotWarning,
  type UnresolvedQuote,
} from '../../../lib/api/portfolio';
import { downloadJson, slugFileName } from '../../../lib/download';
import { listAllMarketObjects, marketObjectHref, marketObjectLabel } from '../../../lib/portfolio/marketObjects';
import { formatTimestamp } from '../../../lib/time';

export interface SnapshotForm {
  id?: string;
  name: string;
  note: string;
  snapshot: MarketSnapshotResponse | null;
}

const fromApi = (s: MarketSnapshotResponse): SnapshotForm => ({ id: s.id, name: s.name, note: s.note ?? '', snapshot: s });

export const snapshotAdapter: EntityAdapter<SnapshotForm> = {
  thing: 'snapshot',
  listPath: '/market-data/snapshots',
  editorPath: id => `/market-data/snapshots/${id}`,
  getId: f => f.id,
  getName: f => f.name,
  setName: (f, name) => ({ ...f, name }),
  async load(id) {
    const res = await marketSnapshots.get(id);
    if (!res.ok && res.httpStatus === 404) return null;
    return fromApi(unwrapResult(res));
  },
  blank: () => ({ name: '', note: '', snapshot: null }),
  async create() {
    throw new Error('Build a snapshot from “New snapshot”.');
  },
  async update(f, _saved, { reason }) {
    return fromApi(unwrapResult(await marketSnapshots.patch(f.id!, { name: f.name.trim(), note: f.note.trim() || null }, { changeReason: reason })));
  },
  async remove(f) {
    unwrapResult(await marketSnapshots.delete(f.id!));
  },
  restore: async id => unwrapResult(await marketSnapshots.restore(id)),
  validate: f => (f.name.trim() ? null : 'Enter a name.'),
  comparable: f => ({ name: f.name.trim(), note: f.note.trim() }),
};

const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';
const PAGE = 50;

function ItemsTable({ snapshotId, refreshKey }: { snapshotId: string; refreshKey: unknown }) {
  const [items, setItems] = useState<SnapshotItem[] | null>(null);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<unknown>(null);
  const [page, setPage] = useState(0);

  useEffect(() => {
    let live = true;
    (async () => {
      const out: SnapshotItem[] = [];
      for (let offset = 0; offset < 100_000; offset += 500) {
        const res = unwrapResult(await listSnapshotItems(snapshotId, { limit: 500, offset }));
        out.push(...(res.items ?? []));
        if (!res.page?.has_more) break;
      }
      return out;
    })()
      .then(async rows => {
        if (!live) return;
        setItems(rows);
        const missing = [...new Set(rows.filter(r => !r.name).map(r => r.kind))] as SnapshotItemKind[];
        if (missing.length) {
          const { rows: objects } = await listAllMarketObjects(missing);
          if (live) setNames(new Map(objects.map(o => [`${o.kind}:${o.id}`, o.name])));
        }
      })
      .catch(err => {
        if (!live) return;
        setError(err);
        setItems([]);
      });
    return () => {
      live = false;
    };
  }, [snapshotId, refreshKey]);

  const shown = (items ?? []).slice(page * PAGE, (page + 1) * PAGE);
  const pages = Math.max(1, Math.ceil((items?.length ?? 0) / PAGE));
  return (
    <Card title="Items" description="Market objects pinned at a version. Pricing with the snapshot reads these versions, whatever the objects look like today.">
      {error ? <ErrorBanner error={error} title="Could not load the items" /> : null}
      {items === null ? (
        <p className="text-sm text-fg-muted" role="status">
          Loading items…
        </p>
      ) : items.length === 0 ? (
        <p className="text-sm text-fg-muted">No items.</p>
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full text-sm" data-testid="snapshot-items">
              <thead>
                <tr className="border-b border-line bg-surface-sunken">
                  <th scope="col" className={`${TH} text-left`}>Kind</th>
                  <th scope="col" className={`${TH} text-left`}>Name</th>
                  <th scope="col" className={`${TH} text-right`}>Version</th>
                </tr>
              </thead>
              <tbody>
                {shown.map(it => {
                  const name = it.name || names.get(`${it.kind}:${it.id}`) || `${it.id.slice(0, 8)}…`;
                  const href = marketObjectHref(it.kind, it.id);
                  return (
                    <tr key={`${it.kind}:${it.id}`} className="border-b border-line-subtle last:border-0" data-testid="snapshot-item-row">
                      <td className="px-3 py-2 text-fg-secondary">{marketObjectLabel(it.kind)}</td>
                      <td className="px-3 py-2 text-fg">
                        {href ? (
                          <Link to={href} className="hover:text-accent hover:underline">
                            {name}
                          </Link>
                        ) : (
                          name
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">v{it.version}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {pages > 1 ? <Pager page={page} pages={pages} onPage={setPage} /> : null}
        </>
      )}
    </Card>
  );
}

function Pager({ page, pages, onPage, hasMore }: { page: number; pages?: number; onPage: (p: number) => void; hasMore?: boolean }) {
  const last = pages !== undefined ? page >= pages - 1 : !hasMore;
  return (
    <div className="mt-2 flex items-center justify-end gap-2 text-xs text-fg-muted">
      <Button size="sm" onClick={() => onPage(page - 1)} disabled={page === 0}>
        Previous
      </Button>
      <span>
        Page {page + 1}
        {pages !== undefined ? ` of ${pages}` : ''}
      </span>
      <Button size="sm" onClick={() => onPage(page + 1)} disabled={last}>
        Next
      </Button>
    </div>
  );
}

function QuotesTable({ snapshotId, refreshKey }: { snapshotId: string; refreshKey: unknown }) {
  const [rows, setRows] = useState<SnapshotQuote[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');

  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(query);
      setPage(0);
    }, 300);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    let live = true;
    setRows(null);
    listSnapshotQuotes(snapshotId, { limit: PAGE, offset: page * PAGE, search })
      .then(res => {
        if (!live) return;
        const data = unwrapResult(res);
        setRows(data.items ?? []);
        setHasMore(!!data.page?.has_more);
        setError(null);
      })
      .catch(err => {
        if (!live) return;
        setError(err);
        setRows([]);
      });
    return () => {
      live = false;
    };
  }, [snapshotId, page, search, refreshKey]);

  // The server filters by `q`; the page filters again so a server without it still narrows the rows.
  const q = search.trim().toLowerCase();
  const shown = (rows ?? []).filter(r => !q || `${r.canonical_id} ${r.source ?? ''}`.toLowerCase().includes(q));

  return (
    <Card title="Quotes" description="Market-data values the items read on the as-of date, as resolved when the snapshot was frozen.">
      {error ? <ErrorBanner error={error} title="Could not load the quotes" /> : null}
      <div className="mb-3 flex items-center gap-3">
        <input
          type="search"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search series"
          aria-label="Search quotes"
          className={`${inputClass} max-w-xs`}
          data-testid="snapshot-quotes-search"
        />
      </div>
      {rows === null ? (
        <p className="text-sm text-fg-muted" role="status">
          Loading quotes…
        </p>
      ) : shown.length === 0 ? (
        <p className="text-sm text-fg-muted">{q ? 'No quote matches.' : 'No quotes: the items read no market-data series.'}</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-sm" data-testid="snapshot-quotes">
            <thead>
              <tr className="border-b border-line bg-surface-sunken">
                <th scope="col" className={`${TH} text-left`}>Series</th>
                <th scope="col" className={`${TH} text-left`}>As of</th>
                <th scope="col" className={`${TH} text-right`}>Value</th>
                <th scope="col" className={`${TH} text-left`}>Source</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(r => (
                <tr key={`${r.canonical_id}:${r.as_of}`} className="border-b border-line-subtle last:border-0" data-testid="snapshot-quote-row">
                  <td className="px-3 py-2 font-mono text-xs text-fg">{r.canonical_id}</td>
                  <td className="px-3 py-2 text-fg-secondary">{r.as_of}</td>
                  <td className="px-3 py-2 text-right font-mono text-xs tabular-nums text-fg">{String(r.value)}</td>
                  <td className="px-3 py-2 text-fg-secondary">{r.source || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {page > 0 || hasMore ? <Pager page={page} onPage={setPage} hasMore={hasMore} /> : null}
    </Card>
  );
}

/**
 * What the build could not pin cleanly: items dated after the as-of (kept, but
 * a price at the snapshot date that reads one is refused) and quote ids market
 * data could not resolve (a price that reads one fails).
 */
export function SnapshotBuildIssues({ warnings, unresolved }: { warnings: SnapshotWarning[]; unresolved: UnresolvedQuote[] }) {
  if (!warnings.length && !unresolved.length) return null;
  return (
    <div className="space-y-3 rounded-lg border border-warn-line bg-warn-tint px-3 py-3 text-xs text-warn" data-testid="snapshot-build-issues">
      {warnings.length ? (
        <div>
          <p className="font-semibold">
            {warnings.length} {warnings.length === 1 ? 'item is' : 'items are'} dated after the as-of date
          </p>
          <p className="mt-0.5">Kept in the snapshot; a price at {warnings[0].as_of} that reads one is refused by the as-of check.</p>
          <ul className="mt-1 list-disc pl-5" data-testid="snapshot-warnings">
            {warnings.map(w => {
              const href = marketObjectHref(w.kind as SnapshotItemKind, w.id);
              const name = w.name || `${w.id.slice(0, 8)}…`;
              return (
                <li key={`${w.kind}:${w.id}:${w.field}`} data-testid="snapshot-warning">
                  {marketObjectLabel(w.kind as SnapshotItemKind)}{' '}
                  {href ? (
                    <Link to={href} className="underline">
                      {name}
                    </Link>
                  ) : (
                    name
                  )}
                  : {w.field} {w.date}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {unresolved.length ? (
        <div>
          <p className="font-semibold">
            {unresolved.length} {unresolved.length === 1 ? 'quote' : 'quotes'} could not be resolved
          </p>
          <p className="mt-0.5">Pricing that reads one of these fails with the usual quote error. Refreeze once market data has them.</p>
          <ul className="mt-1 list-disc pl-5" data-testid="snapshot-unresolved">
            {unresolved.map(u => (
              <li key={`${u.canonical_id}:${u.as_of}`} data-testid="snapshot-unresolved-quote">
                <span className="font-mono">{u.canonical_id}</span> at {u.as_of}: {u.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function Summary({ s }: { s: MarketSnapshotResponse }) {
  const n = (v: number | null) => (v === null ? '—' : v.toLocaleString());
  const fact = (label: string, value: React.ReactNode, testId?: string) => (
    <div className="rounded-lg bg-surface-sunken p-3">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="mt-0.5 text-sm font-medium text-fg" data-testid={testId}>
        {value}
      </dd>
    </div>
  );
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
      {fact('As of', s.as_of, 'snapshot-asof-value')}
      {fact('Status', <SnapshotStatusChip status={s.status} />)}
      {fact('Source', snapshotSourceLabel(s.source))}
      {fact('Items', n(itemCount(s)), 'snapshot-item-count')}
      {fact('Quotes', n(quoteCount(s)), 'snapshot-quote-count')}
      {fact('Frozen', s.frozen_at ? formatTimestamp(s.frozen_at) : '—')}
    </dl>
  );
}

export default function SnapshotDetail() {
  const { id } = useParams();
  const editor = useEntityEditor(snapshotAdapter, id);
  const { confirm, dialog } = useConfirmDialog();
  const [refreshKey, setRefreshKey] = useState(0);
  const [refreezing, setRefreezing] = useState(false);
  const [refreezeError, setRefreezeError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const snap = editor.saved?.snapshot ?? null;
  const justBuilt = (useLocation().state as { built?: boolean } | null)?.built === true;

  const refreeze = useCallback(async () => {
    if (!snap) return;
    const ok = await confirm({
      title: `Refreeze “${snap.name}”?`,
      message: `The quote values are read again for ${snap.as_of} and replace the stored ones. The pinned item versions do not change.`,
      confirmLabel: 'Refreeze',
    });
    if (!ok) return;
    setRefreezing(true);
    setRefreezeError(null);
    try {
      unwrapResult(await refreezeSnapshot(snap.id));
      await editor.reload();
      setRefreshKey(k => k + 1);
      setNotice(`Refroze the quote values at ${snap.as_of}.`);
    } catch (err) {
      setRefreezeError(err);
    } finally {
      setRefreezing(false);
    }
  }, [snap, confirm, editor]);

  const extra = useMemo(
    () =>
      snap ? (
        <Button onClick={() => void refreeze()} disabled={refreezing} data-testid="snapshot-refreeze">
          {refreezing ? 'Refreezing…' : 'Refreeze'}
        </Button>
      ) : null,
    [snap, refreeze, refreezing],
  );

  return (
    <>
      <EntityEditorShell<SnapshotForm>
        editor={editor}
        listLabel="Snapshots"
        kindLabel="Snapshot"
        subtitle="Frozen market inputs for one as-of date"
        history={{ entityPath: MARKET_SNAPSHOTS_PATH, restoreKeys: ['name', 'note'] }}
        onExport={f => f.snapshot && downloadJson(slugFileName(f.name || 'snapshot'), [f.snapshot])}
        extraActions={extra}
        namePlaceholder="Snapshot name"
      >
        {draft =>
          draft.snapshot ? (
            <div className="space-y-6">
              {notice ? <Notice onDismiss={() => setNotice(null)}>{notice}</Notice> : null}
              {refreezeError ? <ErrorBanner error={refreezeError} thing="snapshot" title="Could not refreeze" onDismiss={() => setRefreezeError(null)} /> : null}
              {justBuilt ? (
                <Notice>
                  Built and frozen: {(draft.snapshot.item_count ?? 0).toLocaleString()} items, {(draft.snapshot.quote_count ?? 0).toLocaleString()} quotes
                  {draft.snapshot.warnings?.length ? `, ${draft.snapshot.warnings.length} dated after the as-of` : ''}
                  {draft.snapshot.unresolved_quotes?.length ? `, ${draft.snapshot.unresolved_quotes.length} unresolved quotes` : ''}.
                </Notice>
              ) : null}
              <Summary s={draft.snapshot} />
              <SnapshotBuildIssues warnings={draft.snapshot.warnings ?? []} unresolved={draft.snapshot.unresolved_quotes ?? []} />
              {draft.snapshot.status === 'frozen' ? (
                <p className="rounded-lg border border-info-line bg-info-tint px-3 py-2 text-xs text-info" data-testid="snapshot-readonly">
                  Frozen: the items and quote values cannot change. Rename it or edit the note; Refreeze reads the quote values again at {draft.snapshot.as_of}. To price
                  with it, choose it under “Market snapshot” on a product page.
                </p>
              ) : (
                <p className="rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-warn">Still building: the items and quotes below may be incomplete.</p>
              )}
              <Card>
                <Field label="Note" htmlFor="snapshot-note-edit">
                  <input
                    id="snapshot-note-edit"
                    value={draft.note}
                    onChange={e => {
                      const note = e.target.value;
                      editor.setDraft(f => ({ ...f, note }));
                    }}
                    className={inputClass}
                    placeholder="Why this snapshot exists"
                  />
                </Field>
              </Card>
              <ItemsTable snapshotId={draft.snapshot.id} refreshKey={refreshKey} />
              <QuotesTable snapshotId={draft.snapshot.id} refreshKey={refreshKey} />
            </div>
          ) : null
        }
      </EntityEditorShell>
      {dialog}
    </>
  );
}
