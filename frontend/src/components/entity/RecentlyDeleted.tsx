import { useCallback, useEffect, useState } from 'react';
import { orchestratorGet, orchestratorPost } from '../../lib/api/orchestrator';
import { unwrapResult } from '../../lib/api/apiError';
import { isTradeOwnedName } from '../../lib/api/saveGraphNaming';
import { formatTimestamp } from '../../lib/time';
import ErrorBanner from '../ui/ErrorBanner';

export interface DeletedRow {
  id: string;
  name: string;
  deleted_at?: string | null;
  updated_at?: string | null;
  body?: Record<string, unknown> | null;
  request?: Record<string, unknown> | null;
}

interface RecentlyDeletedProps {
  /** API path of the entity table, e.g. `/v1/curves`. */
  entityPath: string;
  /** Plural noun for the heading ("curves"). */
  plural: string;
  /** Name shown for a row (default: the row name). */
  label?: (row: DeletedRow) => string;
  /** Rows that should not be listed (e.g. another page's kind sharing the table). */
  include?: (row: DeletedRow) => boolean;
  /** Custom loader of the deleted rows (default: `GET {path}?deleted=only`). */
  loadRows?: () => Promise<DeletedRow[]>;
  /** Custom restore (default: `POST {path}/{id}:restore`). */
  restore?: (row: DeletedRow) => Promise<void>;
  /** Called after a successful restore (reload the list). */
  onRestored?: (row: DeletedRow) => void;
  /** Bumped by the page after it deletes something, to refresh the section. */
  refreshKey?: unknown;
}

function ownedByTrade(row: DeletedRow): boolean {
  const owner = (row.body?.owner ?? null) as { kind?: unknown } | null;
  if (owner && owner.kind === 'trade') return true;
  if (row.body && typeof row.body === 'object' && 'owned_by_trade' in row.body) return true;
  return isTradeOwnedName(row.name);
}

/**
 * "Recently deleted": a closed section under every entity list that reads
 * the soft-deleted rows from the API (`?deleted=only`) and restores one with
 * `POST {path}/{id}:restore`. Rows a saved trade made for its own pricing
 * are not shown: they come back with the trade.
 */
const DELETED_PAGE = 50;

export default function RecentlyDeleted({ entityPath, plural, label, include, loadRows, restore: customRestore, onRestored, refreshKey }: RecentlyDeletedProps) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<DeletedRow[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [restored, setRestored] = useState<string | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);

  // One page at a time (newest first); "Show more" reads the next page.
  const load = useCallback(
    async (offset = 0) => {
      setError(null);
      try {
        let items: DeletedRow[];
        let more = false;
        if (loadRows) {
          items = await loadRows();
        } else {
          const page = unwrapResult(
            await orchestratorGet<{ items: DeletedRow[]; page?: { has_more?: boolean } }>(
              `${entityPath}?deleted=only&sort=-updated_at&limit=${DELETED_PAGE}&offset=${offset}`,
              { quiet: true },
            ),
          );
          items = page.items;
          more = page.page?.has_more === true;
        }
        const shown = items.filter(row => !ownedByTrade(row) && (!include || include(row)));
        setRows(prev => (offset === 0 ? shown : [...(prev ?? []), ...shown]));
        setNextOffset(more ? offset + DELETED_PAGE : null);
      } catch (err) {
        setError(err);
        setRows(prev => prev ?? []);
      }
    },
    [entityPath, include, loadRows],
  );

  useEffect(() => {
    if (open) void load();
  }, [open, load, refreshKey]);

  const restore = async (row: DeletedRow) => {
    setBusy(row.id);
    setError(null);
    try {
      if (customRestore) await customRestore(row);
      else unwrapResult(await orchestratorPost(`${entityPath}/${encodeURIComponent(row.id)}:restore`, {}));
      setRestored((label ?? (r => r.name))(row));
      onRestored?.(row);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  const nameOf = label ?? (r => r.name);
  return (
    <details
      className="mt-6 rounded-xl border border-line bg-surface-raised"
      open={open}
      onToggle={event => setOpen((event.target as HTMLDetailsElement).open)}
      data-testid="recently-deleted"
    >
      <summary className="cursor-pointer select-none px-4 py-2.5 text-sm font-medium text-fg-secondary hover:text-fg">
        Recently deleted {plural}
      </summary>
      <div className="border-t border-line px-4 py-3 text-sm">
        {error ? <ErrorBanner error={error} title="Could not restore" /> : null}
        {restored ? (
          <p className="mb-2 text-ok" role="status">
            Restored “{restored}”.
          </p>
        ) : null}
        {rows === null ? (
          <p className="text-fg-muted">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-fg-muted">Nothing deleted.</p>
        ) : (
          <ul className="divide-y divide-line-subtle">
            {rows.map(row => (
              <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid="recently-deleted-row">
                <span className="min-w-0 break-words text-fg">
                  {nameOf(row)}
                  <span className="ml-2 text-xs text-fg-muted">deleted {formatTimestamp(row.deleted_at ?? row.updated_at)}</span>
                </span>
                <button
                  type="button"
                  className="rounded-md border border-line-strong px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface-hover disabled:opacity-60"
                  onClick={() => void restore(row)}
                  disabled={busy !== null}
                  data-testid="recently-deleted-restore"
                >
                  {busy === row.id ? 'Restoring…' : 'Restore'}
                </button>
              </li>
            ))}
          </ul>
        )}
        {nextOffset !== null ? (
          <button
            type="button"
            className="mt-2 text-xs text-accent hover:underline"
            onClick={() => void load(nextOffset)}
            data-testid="recently-deleted-more"
          >
            Show more
          </button>
        ) : null}
      </div>
    </details>
  );
}
