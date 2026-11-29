// A book's stored trade blocks: the status (current / stale / missing, how
// many, size, last built; apart from those, the trades the last block build
// could not build, with the reason per product) and "Build blocks", which
// queues a `block_build` maintenance run and links to it. Shown only in the
// collapsed Diagnostics section at the bottom of the book editor, when the
// "Show technical details" setting is on (runs build missing blocks
// themselves; nothing here is needed to value a book).
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../ui/Button';
import ErrorBanner from '../ui/ErrorBanner';
import { unwrapResult } from '../../lib/api/apiError';
import {
  BLOCK_STATE_LABEL,
  BLOCKS_PURPOSE,
  blockSentence,
  blockState,
  buildBookBlocks,
  cannotBuildProducts,
  formatBytes,
  getBookBlocks,
  type BlockState,
  type BookBlockStatus,
} from '../../lib/api/tradeBlocks';
import { formatTimestamp } from '../../lib/time';
import { productLabel } from '../../lib/portfolio/products';

const STATE_CLASS: Record<BlockState, string> = {
  current: 'border-ok-line bg-ok-tint text-ok',
  stale: 'border-warn-line bg-warn-tint text-warn',
  missing: 'border-warn-line bg-warn-tint text-warn',
  empty: 'border-line bg-surface-sunken text-fg-secondary',
};

export function BlockStateChip({ state }: { state: BlockState }) {
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium ${STATE_CLASS[state]}`} data-testid="blocks-state" data-state={state}>
      {BLOCK_STATE_LABEL[state]}
    </span>
  );
}

export interface BookBlocks {
  status: BookBlockStatus | null;
  error: unknown;
  loading: boolean;
  reload: () => Promise<void>;
}

export function useBookBlocks(bookId: string | null | undefined): BookBlocks {
  const [status, setStatus] = useState<BookBlockStatus | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const reload = useCallback(async () => {
    if (!bookId) return;
    setLoading(true);
    const res = await getBookBlocks(bookId, { quiet: true });
    if (res.ok && typeof res.data?.trades === 'number') {
      setStatus(res.data);
      setError(null);
    } else if (res.ok) {
      setStatus(null);
      setError(new Error('This server does not report trade blocks (an older release).'));
    } else {
      setError(res);
    }
    setLoading(false);
  }, [bookId]);
  useEffect(() => {
    setStatus(null);
    void reload();
  }, [reload]);
  return { status, error, loading, reload };
}

/** The figures and the Build button (shared by the card and the dialog). */
export function BookBlocksBody({ bookId, blocks }: { bookId: string; blocks: BookBlocks }) {
  const [busy, setBusy] = useState(false);
  const [buildError, setBuildError] = useState<unknown>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const { status, error, loading, reload } = blocks;
  const state = status ? blockState(status) : null;

  const build = async () => {
    setBusy(true);
    setBuildError(null);
    try {
      const res = unwrapResult(await buildBookBlocks(bookId));
      setRunId(res.run_id);
    } catch (err) {
      setBuildError(err);
    } finally {
      setBusy(false);
    }
  };

  const n = (v: number) => v.toLocaleString('en-US');
  const cannot = cannotBuildProducts(status);
  return (
    <div className="space-y-3 text-sm" data-testid="book-blocks">
      <p className="text-fg-secondary">{BLOCKS_PURPOSE}</p>
      {error ? <ErrorBanner error={error} title="Could not read the block status" /> : null}
      {!status && !error ? (
        <p className="text-xs text-fg-muted" role="status">
          Reading the block status…
        </p>
      ) : null}
      {status && state ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <BlockStateChip state={state} />
            {status.cannot_build ? (
              <span className="inline-flex items-center rounded border border-warn-line bg-warn-tint px-1.5 py-0.5 text-[11px] font-medium text-warn" data-testid="blocks-cannot-build-chip">
                {n(status.cannot_build)} cannot build
              </span>
            ) : null}
            <span className="text-xs text-fg-muted" data-testid="blocks-sentence">
              {blockSentence(status)}
            </span>
          </div>
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-6" data-testid="blocks-figures">
            {[
              ['Current', n(status.current), 'blocks-current'],
              ['Stale', n(status.stale), 'blocks-stale'],
              ['Missing', n(status.missing), 'blocks-missing'],
              ['Cannot build', n(status.cannot_build ?? 0), 'blocks-cannot-build-count'],
              ['Size', formatBytes(status.bytes), 'blocks-bytes'],
              ['Last built', status.last_built_at ? formatTimestamp(status.last_built_at) : 'never', 'blocks-last-built'],
            ].map(([label, value, id]) => (
              <div key={id} className="rounded-lg bg-surface-sunken px-3 py-2">
                <dt className="text-[11px] text-fg-muted">{label}</dt>
                <dd className="font-mono text-xs text-fg" data-testid={id}>
                  {value}
                </dd>
              </div>
            ))}
          </dl>
          {status.mode === 'off' ? (
            <p className="rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-warn" data-testid="blocks-mode-off">
              Stored blocks are switched off on this server: runs build every trade each time. A build still stores the blocks for when they are switched on.
            </p>
          ) : null}
          {cannot.length ? (
            <div className="rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs" data-testid="blocks-cannot-build">
              <p className="font-medium text-warn">
                Cannot build on the last build's market
                {status.last_build_run_id ? (
                  <>
                    {' · '}
                    <Link to={`/portfolio/runs/${encodeURIComponent(status.last_build_run_id)}`} className="font-normal underline" data-testid="blocks-last-build-run">
                      the build run
                    </Link>
                  </>
                ) : null}
              </p>
              <p className="mt-0.5 text-fg-muted">Building again on the same market does not change these; runs refuse those trades with the same reason.</p>
              <ul className="mt-1.5 space-y-1.5">
                {cannot.map(p => (
                  <li key={p.product_kind} data-testid="blocks-cannot-build-product" data-product={p.product_kind}>
                    <span className="font-medium text-fg">{productLabel(p.product_kind)}</span>
                    <span className="text-fg-secondary"> · {n(p.cannot_build ?? 0)} {p.cannot_build === 1 ? 'trade' : 'trades'}</span>
                    {(p.reasons ?? []).map(r => (
                      <span key={r.code} className="block pl-3 text-fg-secondary" data-testid="blocks-cannot-build-reason">
                        <span className="font-mono">{r.code}</span>
                        {` (${n(r.count)})`}
                        {r.message ? <span className="block text-fg-muted">{r.message}</span> : null}
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <p className="text-[11px] text-fg-muted">
            {n(status.trades)} {status.trades === 1 ? 'trade' : 'trades'} in the book and the books below it. A run builds any missing or stale block itself and stores it; building
            ahead saves that time on the next run. A build uses the market context of the latest frozen snapshot.
          </p>
          {status.by_product?.length ? (
            <details>
              <summary className="cursor-pointer text-xs text-fg-muted">Per product</summary>
              <table className="mt-2 w-full text-xs" data-testid="blocks-by-product">
                <thead>
                  <tr className="border-b border-line text-left text-fg-muted">
                    {['Product', 'Trades', 'Current', 'Stale', 'Missing', 'Cannot build', 'Size'].map((h, i) => (
                      <th key={h} scope="col" className={`px-2 py-1 font-semibold ${i ? 'text-right' : ''}`}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {status.by_product.map(p => (
                    <tr key={p.product_kind} className="border-b border-line-subtle last:border-0 text-fg-secondary">
                      <td className="px-2 py-1 text-fg">{productLabel(p.product_kind)}</td>
                      <td className="px-2 py-1 text-right tabular-nums">{n(p.trades ?? 0)}</td>
                      <td className="px-2 py-1 text-right tabular-nums">{n(p.current ?? 0)}</td>
                      <td className="px-2 py-1 text-right tabular-nums">{n(p.stale ?? 0)}</td>
                      <td className="px-2 py-1 text-right tabular-nums">{n(p.missing ?? 0)}</td>
                      <td className={`px-2 py-1 text-right tabular-nums ${p.cannot_build ? 'text-warn' : ''}`} title={(p.reasons ?? []).map(r => r.code).join(', ') || undefined}>
                        {n(p.cannot_build ?? 0)}
                      </td>
                      <td className="px-2 py-1 text-right tabular-nums">{formatBytes(p.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-1 font-mono text-[10px] text-fg-disabled">schema {status.schema_key}</p>
            </details>
          ) : null}
        </>
      ) : null}
      {buildError ? <ErrorBanner error={buildError} title="Could not start the build" /> : null}
      {runId ? (
        <p className="rounded-lg border border-info-line bg-info-tint px-3 py-2 text-xs text-info" role="status" data-testid="blocks-build-started">
          Build queued.{' '}
          <Link to={`/portfolio/runs/${encodeURIComponent(runId)}`} className="font-medium underline" data-testid="blocks-build-run">
            Open the run
          </Link>
          {' · '}
          <button type="button" className="underline" onClick={() => void reload()}>
            refresh the status
          </button>
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" size="sm" onClick={() => void build()} disabled={busy || !status || status.trades === 0} data-testid="blocks-build">
          {busy ? 'Queuing…' : 'Build blocks'}
        </Button>
        <Button size="sm" onClick={() => void reload()} disabled={loading} data-testid="blocks-refresh">
          {loading ? 'Reading…' : 'Refresh'}
        </Button>
      </div>
    </div>
  );
}

function BookBlocksLoaded({ bookId }: { bookId: string }) {
  const blocks = useBookBlocks(bookId);
  return <BookBlocksBody bookId={bookId} blocks={blocks} />;
}

/**
 * The book's Diagnostics section: collapsed, read only when opened (the
 * block status is not requested until then).
 */
export function BookDiagnostics({ bookId }: { bookId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-xl border border-line bg-surface-raised px-5 py-3"
      onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      data-testid="book-diagnostics"
    >
      <summary className="cursor-pointer text-sm font-semibold text-fg-secondary" data-testid="book-diagnostics-toggle">
        Diagnostics
      </summary>
      <div className="mt-3">
        <p className="mb-3 text-xs text-fg-muted">Trade blocks: the trade data prepared and stored for faster runs. Runs build what is missing themselves.</p>
        {open ? <BookBlocksLoaded bookId={bookId} /> : null}
      </div>
    </details>
  );
}
