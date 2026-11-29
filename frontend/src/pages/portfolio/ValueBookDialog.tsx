// "Value book": queue a valuation run of a book on a frozen market snapshot
// (the latest one that covers the book by default) and open the run. The run
// options (sub-books, batch size, concurrency, cash flows, products) are
// folded away; the defaults are the server's. A snapshot that misses market
// objects the book reads is valued only when asked ("Value anyway
// (partial)"); the API's 422 `snapshot_incomplete` is shown with its missing
// objects and the two ways on.
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import { Field, inputClass } from '../../components/ui/Field';
import Modal from '../../components/ui/Modal';
import CoverageSnapshotPicker, { defaultSnapshotId, SnapshotIncompletePanel, useBookSnapshots, useBuildBookSnapshot } from '../../components/portfolio/CoverageSnapshotPicker';
import { parseSnapshotIncomplete, type SnapshotCoverage } from '../../lib/api/snapshotCoverage';
import { unwrapResult } from '../../lib/api/apiError';
import type { ProductKind } from '../../lib/api/portfolio';
import { createRun, DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE, MAX_CONCURRENCY, type RunConfig } from '../../lib/api/runs';
import { PRODUCTS } from '../../lib/portfolio/products';
import { getAsOfDate } from '../../lib/asOfDate';
import { useShowTechnicalDetails } from '../../lib/portfolio/technicalDetails';

export interface ValueBookTarget {
  id: string;
  name: string;
  /** Positions in the book and the books below it (shown; null = unknown). */
  positions?: number | null;
  hasSubBooks?: boolean;
}

/** The run config from the dialog's fields; null + message when a field is invalid. */
export function configFromFields(f: {
  includeSubBooks: boolean;
  batchSize: string;
  maxConcurrency: string;
  includeFlows: boolean;
  products: ProductKind[];
}): { config: RunConfig; error: string | null } {
  const config: RunConfig = { include_sub_books: f.includeSubBooks, include_flows: f.includeFlows };
  const batch = f.batchSize.trim() === '' ? DEFAULT_BATCH_SIZE : Number(f.batchSize);
  if (!Number.isInteger(batch) || batch < 1 || batch > MAX_BATCH_SIZE) return { config, error: `Batch size: a whole number from 1 to ${MAX_BATCH_SIZE.toLocaleString('en-US')}.` };
  config.batch_size = batch;
  if (f.maxConcurrency.trim() !== '') {
    const c = Number(f.maxConcurrency);
    if (!Number.isInteger(c) || c < 1 || c > MAX_CONCURRENCY) return { config, error: `Concurrency: a whole number from 1 to ${MAX_CONCURRENCY}, or empty for the server's setting.` };
    config.max_concurrency = c;
  }
  if (f.products.length === 0) return { config, error: 'Choose at least one product.' };
  if (f.products.length < PRODUCTS.length) config.products = f.products;
  return { config, error: null };
}

export default function ValueBookDialog({ book, onClose }: { book: ValueBookTarget; onClose: () => void }) {
  const navigate = useNavigate();
  const snapData = useBookSnapshots(book.id);
  const [snapshotId, setSnapshotId] = useState('');
  const [coverage, setCoverage] = useState<SnapshotCoverage | null>(null);
  const [allowPartial, setAllowPartial] = useState(false);
  const [includeSubBooks, setIncludeSubBooks] = useState(true);
  const [technical] = useShowTechnicalDetails();
  const [batchSize, setBatchSize] = useState(String(DEFAULT_BATCH_SIZE));
  const [maxConcurrency, setMaxConcurrency] = useState('');
  const [includeFlows, setIncludeFlows] = useState(false);
  const [products, setProducts] = useState<ProductKind[]>(PRODUCTS.map(p => p.kind));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // Default: the latest snapshot that covers the book (else the latest).
  useEffect(() => {
    if (snapData.snapshots && !snapshotId) setSnapshotId(defaultSnapshotId(snapData.snapshots, snapData.covering));
  }, [snapData.snapshots, snapData.covering, snapshotId]);
  useEffect(() => {
    setAllowPartial(false);
    setError(null);
  }, [snapshotId]);
  const { build, building } = useBuildBookSnapshot(book.name, snapData, setSnapshotId);

  const { config, error: fieldError } = configFromFields({ includeSubBooks, batchSize, maxConcurrency, includeFlows, products });
  const incomplete = coverage !== null && !coverage.complete;
  const blockedByCoverage = incomplete && !allowPartial;

  const refusal = parseSnapshotIncomplete(error);
  const refusedAsOf = snapData.snapshots?.find(x => x.id === (refusal?.snapshotId ?? snapshotId))?.as_of ?? getAsOfDate();

  const submit = async (partial = allowPartial) => {
    if (!snapshotId || fieldError || (incomplete && !partial)) return;
    setBusy(true);
    setError(null);
    try {
      const run = unwrapResult(await createRun({ book_id: book.id, market_snapshot_id: snapshotId, config: partial ? { ...config, allow_partial: true } : config }));
      navigate(`/portfolio/runs/${encodeURIComponent(run.id)}`);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const toggleProduct = (kind: ProductKind) => setProducts(prev => (prev.includes(kind) ? prev.filter(k => k !== kind) : [...prev, kind]));

  return (
    <Modal
      title={`Value ${book.name}`}
      onClose={onClose}
      testId="value-book-dialog"
      width="max-w-xl"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy || !snapshotId || !!fieldError || blockedByCoverage} data-testid="value-book-submit">
            {busy ? 'Queuing…' : allowPartial ? 'Value anyway (partial)' : 'Value book'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p>
          Values every position of the book{includeSubBooks && book.hasSubBooks ? ' and of the books below it' : ''} on a market snapshot: one result per position, on
          the Runs page.
          {book.positions != null ? (
            <span className="block pt-1 text-xs text-fg-muted" data-testid="value-book-positions">
              {book.positions.toLocaleString('en-US')} {book.positions === 1 ? 'position' : 'positions'}
              {book.hasSubBooks ? ' with the sub-books' : ''}.
            </span>
          ) : null}
        </p>
        {refusal ? (
          <SnapshotIncompletePanel
            refusal={refusal}
            partialLabel="Value anyway (partial)"
            onPartial={() => void submit(true)}
            onBuild={() => void build(refusedAsOf)}
            buildAsOf={refusedAsOf}
            building={building}
            busy={busy}
            testId="value-book-incomplete"
          />
        ) : error ? (
          <ErrorBanner error={error} title="Could not queue the run" />
        ) : null}
        <CoverageSnapshotPicker
          bookId={book.id}
          bookName={book.name}
          data={snapData}
          value={snapshotId}
          onChange={setSnapshotId}
          onCoverage={setCoverage}
          includeSubBooks={includeSubBooks}
          recheckKey={refusal ? 'refused' : 'ok'}
          id="value-book-snapshot"
          testId="value-book-snapshot"
          hint={undefined}
        />
        {incomplete ? (
          <label className="flex items-start gap-2 rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-fg" data-testid="value-book-partial">
            <input type="checkbox" checked={allowPartial} onChange={e => setAllowPartial(e.target.checked)} className="mt-0.5" data-testid="value-book-allow-partial" />
            <span>
              Value anyway (partial): the positions that use market data missing from the snapshot are not valued, the others are.
            </span>
          </label>
        ) : null}

        <details className="rounded-lg border border-line bg-surface-sunken/40 px-3 py-2" data-testid="value-book-options">
          <summary className="cursor-pointer text-xs font-medium text-fg-muted">Options</summary>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex items-center gap-2 text-sm text-fg sm:col-span-2">
              <input type="checkbox" checked={includeSubBooks} onChange={e => setIncludeSubBooks(e.target.checked)} data-testid="value-book-sub-books" />
              Include the books below it
            </label>
            <label className="flex items-center gap-2 text-sm text-fg sm:col-span-2">
              <input type="checkbox" checked={includeFlows} onChange={e => setIncludeFlows(e.target.checked)} data-testid="value-book-flows" />
              Keep each trade's cash flows with its result
            </label>
            <fieldset className="sm:col-span-2">
              <legend className="mb-1.5 text-xs font-medium text-fg-muted">Products</legend>
              <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                {PRODUCTS.map(p => (
                  <label key={p.kind} className="flex items-center gap-1.5 text-xs text-fg">
                    <input type="checkbox" checked={products.includes(p.kind)} onChange={() => toggleProduct(p.kind)} data-testid={`value-book-product-${p.kind}`} />
                    {p.plural}
                  </label>
                ))}
              </div>
            </fieldset>
          </div>
          {technical ? (
            <details className="mt-3 rounded-lg border border-line px-3 py-2" data-testid="value-book-diagnostics">
              <summary className="cursor-pointer text-xs font-medium text-fg-muted">Diagnostics</summary>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="Batch size" unit="trades per engine request" htmlFor="value-book-batch">
                  <input id="value-book-batch" inputMode="numeric" value={batchSize} onChange={e => setBatchSize(e.target.value)} className={inputClass} data-testid="value-book-batch" />
                </Field>
                <Field label="Concurrency" unit="engine requests in flight" htmlFor="value-book-concurrency" hint="Empty: the server's setting.">
                  <input
                    id="value-book-concurrency"
                    inputMode="numeric"
                    value={maxConcurrency}
                    onChange={e => setMaxConcurrency(e.target.value)}
                    placeholder="server default"
                    className={inputClass}
                    data-testid="value-book-concurrency"
                  />
                </Field>
              </div>
            </details>
          ) : null}
          {fieldError ? (
            <p className="mt-2 text-xs text-error" role="alert" data-testid="value-book-field-error">
              {fieldError}
            </p>
          ) : null}
        </details>
      </div>
    </Modal>
  );
}
