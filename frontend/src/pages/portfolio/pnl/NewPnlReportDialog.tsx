// "New P&L report": a book, then either two of its finished valuation runs
// or two frozen snapshots (the book's run on each is reused when there is
// one, else queued), and the factor split. With snapshots, each picker shows
// what the snapshot holds for the book and can build one; when one misses
// objects, "Report anyway (partial)" sends `allow_partial` (the runs are
// queued allowing the missing objects; the positions that read one land in
// the report as excluded). The API's 422 `snapshot_incomplete` is shown with
// the missing objects and the same two ways on.
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '../../../components/ui/Button';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import { Field, inputClass } from '../../../components/ui/Field';
import Modal from '../../../components/ui/Modal';
import CoverageSnapshotPicker, { defaultSnapshotId, SnapshotIncompletePanel, useBookSnapshots, useBuildBookSnapshot } from '../../../components/portfolio/CoverageSnapshotPicker';
import { unwrapResult } from '../../../lib/api/apiError';
import { buildBookTree, flattenBookTree, listBookTree, type BookNode } from '../../../lib/api/portfolio';
import { createPnlReport, MAX_FACTORS, type PnlReportCreate } from '../../../lib/api/pnl';
import { listRuns, unpricedCount, type RunResponse } from '../../../lib/api/runs';
import { parseSnapshotIncomplete, type SnapshotCoverage } from '../../../lib/api/snapshotCoverage';
import { getAsOfDate } from '../../../lib/asOfDate';

export type PnlSource = 'runs' | 'snapshots';

/** The API error code of a failed call (unwrapResult throws an error carrying the envelope). */
function errorCode(err: unknown): string | undefined {
  const e = err as { code?: string; envelope?: { code?: string } } | null;
  return e?.envelope?.code ?? e?.code;
}

/** Why the two picks cannot make a report (null: they can). */
export function pairProblem(a: { id: string; as_of: string } | null | undefined, b: { id: string; as_of: string } | null | undefined, what: 'run' | 'snapshot'): string | null {
  if (!a || !b) return `Choose ${what} A and ${what} B.`;
  if (a.id === b.id) return `A and B are the same ${what}: choose two.`;
  if (a.as_of > b.as_of) return `${what === 'run' ? 'Run' : 'Snapshot'} A (${a.as_of}) is dated after B (${b.as_of}): A is the older one.`;
  return null;
}

const runLabel = (r: RunResponse) => {
  const unpriced = unpricedCount(r.progress);
  return `${r.as_of} · ${r.market_snapshot_name ?? r.market_snapshot_id.slice(0, 8)} · ${r.progress.priced.toLocaleString('en-US')} priced${unpriced ? `, ${unpriced.toLocaleString('en-US')} not` : ''} · run ${r.id.slice(0, 8)}`;
};

export default function NewPnlReportDialog({ initialBookId, onClose }: { initialBookId?: string; onClose: () => void }) {
  const navigate = useNavigate();
  const [books, setBooks] = useState<BookNode[] | null>(null);
  const [bookId, setBookId] = useState(initialBookId ?? '');
  const [source, setSource] = useState<PnlSource>('snapshots');
  const [runs, setRuns] = useState<RunResponse[] | null>(null);
  const [runA, setRunA] = useState('');
  const [runB, setRunB] = useState('');
  const [snapA, setSnapA] = useState('');
  const [snapB, setSnapB] = useState('');
  const [covA, setCovA] = useState<SnapshotCoverage | null>(null);
  const [covB, setCovB] = useState<SnapshotCoverage | null>(null);
  const [partial, setPartial] = useState(false);
  const [byFactor, setByFactor] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const snapData = useBookSnapshots(bookId || null);

  useEffect(() => {
    let live = true;
    listBookTree()
      .then(res => {
        if (!live) return;
        const nodes = res.ok ? flattenBookTree(buildBookTree(res.data)) : [];
        setBooks(nodes);
        setBookId(prev => prev || nodes[0]?.book.id || '');
      })
      .catch(() => live && setBooks([]));
    return () => {
      live = false;
    };
  }, []);

  // The book's finished valuation runs, newest first; B = the newest, A = the one before.
  useEffect(() => {
    let live = true;
    setRuns(null);
    setRunA('');
    setRunB('');
    if (!bookId) return;
    listRuns({ bookId, status: 'done', limit: 100, offset: 0 })
      .then(res => {
        if (!live) return;
        const rows = (res.ok ? (res.data.items ?? []) : []).filter(r => (r.kind ?? 'valuation') === 'valuation');
        setRuns(rows);
        setRunB(rows[0]?.id ?? '');
        setRunA(rows.find(r => rows[0] && r.as_of < rows[0].as_of)?.id ?? rows[1]?.id ?? '');
      })
      .catch(() => live && setRuns([]));
    return () => {
      live = false;
    };
  }, [bookId]);

  // Snapshots: B = the latest covering the book, A = the one before.
  useEffect(() => {
    setSnapA('');
    setSnapB('');
  }, [bookId]);
  useEffect(() => {
    if (!snapData.snapshots) return;
    if (!snapB) setSnapB(defaultSnapshotId(snapData.snapshots, snapData.covering, 0));
    if (!snapA) setSnapA(defaultSnapshotId(snapData.snapshots, snapData.covering, 1));
  }, [snapData.snapshots, snapData.covering, snapA, snapB]);
  useEffect(() => {
    setPartial(false);
    setError(null);
  }, [snapA, snapB, bookId]);

  const book = books?.find(n => n.book.id === bookId)?.book ?? null;
  const rA = runs?.find(r => r.id === runA) ?? null;
  const rB = runs?.find(r => r.id === runB) ?? null;
  const sA = snapData.snapshots?.find(s => s.id === snapA) ?? null;
  const sB = snapData.snapshots?.find(s => s.id === snapB) ?? null;
  const problem = useMemo(
    () => (source === 'runs' ? pairProblem(rA, rB, 'run') : pairProblem(sA, sB, 'snapshot')),
    [source, rA, rB, sA, sB],
  );
  const incomplete = source === 'snapshots' && ((covA !== null && !covA.complete) || (covB !== null && !covB.complete));
  const blocked = !bookId || !!problem || (incomplete && !partial);
  const refusal = source === 'snapshots' ? parseSnapshotIncomplete(error) : null;
  // The panel's build replaces the snapshot the API refused (B unless it named A).
  const refusedSide = refusal?.snapshotId && refusal.snapshotId === snapA && refusal.snapshotId !== snapB ? 'a' : 'b';
  const { build, building } = useBuildBookSnapshot(book?.name ?? 'Book', snapData, refusedSide === 'a' ? setSnapA : setSnapB);
  const refusedAsOf = (refusedSide === 'a' ? sA : sB)?.as_of ?? getAsOfDate();

  const submit = async (allowPartial = partial) => {
    if (!bookId || problem || (incomplete && !allowPartial)) return;
    setBusy(true);
    setError(null);
    try {
      let body: PnlReportCreate;
      if (source === 'runs') body = { book_id: bookId, run_a_id: runA, run_b_id: runB, explain_by_factor: byFactor };
      else body = { book_id: bookId, snapshot_a_id: snapA, snapshot_b_id: snapB, explain_by_factor: byFactor, ...(allowPartial ? { allow_partial: true } : {}) };
      const report = unwrapResult(await createPnlReport(body));
      navigate(`/portfolio/pnl/${encodeURIComponent(report.id)}`);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const runOptions = (runs ?? []).map(r => (
    <option key={r.id} value={r.id}>
      {runLabel(r)}
    </option>
  ));

  return (
    <Modal
      title="New P&L report"
      onClose={onClose}
      testId="pnl-new-dialog"
      width="max-w-2xl"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy || blocked} data-testid="pnl-new-submit">
            {busy ? 'Queuing…' : partial ? 'Report anyway (partial)' : 'Create report'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p>
          How the value of the book moved from A (older) to B (newer): carry (A’s market at B’s date), market move, new, removed and amended trades, and what could not be valued. The
          trades in both are valued once more for the carry.
        </p>
        {refusal ? (
          <SnapshotIncompletePanel
            refusal={refusal}
            partialLabel="Report anyway (partial)"
            onPartial={() => void submit(true)}
            onBuild={() => void build(refusedAsOf)}
            buildAsOf={refusedAsOf}
            building={building}
            busy={busy}
            testId="pnl-new-incomplete"
          />
        ) : error ? (
          <ErrorBanner error={error} title="Could not queue the report" />
        ) : null}
        {byFactor && errorCode(error) === 'pnl_too_many_factors' ? (
          <p className="-mt-2 text-xs">
            <button
              type="button"
              className="text-accent hover:underline"
              onClick={() => {
                setByFactor(false);
                setError(null);
              }}
              data-testid="pnl-new-drop-factor"
            >
              Untick the factor split
            </button>{' '}
            <span className="text-fg-muted">and create the report with carry and market move only.</span>
          </p>
        ) : null}
        <Field label="Book" htmlFor="pnl-new-book" hint="The report includes the books below it when the runs do.">
          <select id="pnl-new-book" value={bookId} onChange={e => setBookId(e.target.value)} className={inputClass} disabled={!books?.length} data-testid="pnl-new-book">
            {books === null ? <option value="">Loading books…</option> : null}
            {books?.length === 0 ? <option value="">No book</option> : null}
            {(books ?? []).map(n => (
              <option key={n.book.id} value={n.book.id}>
                {`${'\u00a0\u00a0'.repeat(n.depth)}${n.book.name}`} ({n.totalPositions.toLocaleString('en-US')})
              </option>
            ))}
          </select>
        </Field>

        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-fg-muted">Compare</legend>
          <div className="flex flex-wrap gap-4 text-sm text-fg">
            <label className="flex items-center gap-2">
              <input type="radio" name="pnl-source" checked={source === 'snapshots'} onChange={() => setSource('snapshots')} data-testid="pnl-new-source-snapshots" />
              Two snapshots (runs reused or queued)
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="pnl-source" checked={source === 'runs'} onChange={() => setSource('runs')} data-testid="pnl-new-source-runs" />
              Two finished runs
            </label>
          </div>
        </fieldset>

        {source === 'runs' ? (
          runs !== null && runs.length < 2 ? (
            <p className="text-xs text-warn" data-testid="pnl-new-few-runs">
              {runs.length === 0 ? 'The book has no finished valuation run.' : 'The book has one finished valuation run.'} Compare two snapshots instead: their runs are queued.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-3">
              <Field label="Run A (older)" htmlFor="pnl-new-run-a">
                <select id="pnl-new-run-a" value={runA} onChange={e => setRunA(e.target.value)} className={inputClass} disabled={!runs} data-testid="pnl-new-run-a">
                  {runs === null ? <option value="">Loading runs…</option> : null}
                  {runOptions}
                </select>
              </Field>
              <Field label="Run B (newer)" htmlFor="pnl-new-run-b">
                <select id="pnl-new-run-b" value={runB} onChange={e => setRunB(e.target.value)} className={inputClass} disabled={!runs} data-testid="pnl-new-run-b">
                  {runs === null ? <option value="">Loading runs…</option> : null}
                  {runOptions}
                </select>
              </Field>
            </div>
          )
        ) : bookId ? (
          <div className="grid grid-cols-1 gap-4">
            <CoverageSnapshotPicker
              bookId={bookId}
              bookName={book?.name ?? 'Book'}
              data={snapData}
              value={snapA}
              onChange={setSnapA}
              onCoverage={setCovA}
              recheckKey={refusal && refusedSide === 'a' ? 'refused' : 'ok'}
              label="Snapshot A (older)"
              id="pnl-new-snap-a"
              testId="pnl-new-snap-a"
            />
            <CoverageSnapshotPicker
              bookId={bookId}
              bookName={book?.name ?? 'Book'}
              data={snapData}
              value={snapB}
              onChange={setSnapB}
              onCoverage={setCovB}
              recheckKey={refusal && refusedSide === 'b' ? 'refused' : 'ok'}
              label="Snapshot B (newer)"
              id="pnl-new-snap-b"
              testId="pnl-new-snap-b"
            />
            {incomplete ? (
              <label className="flex items-start gap-2 rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-fg" data-testid="pnl-new-partial">
                <input type="checkbox" checked={partial} onChange={e => setPartial(e.target.checked)} className="mt-0.5" data-testid="pnl-new-allow-partial" />
                <span>
                  Report anyway (partial): the runs on the two snapshots are queued allowing the missing objects (an existing run of the book is reused); the positions that
                  read one are refused and land in the report as excluded (no P&L).
                </span>
              </label>
            ) : null}
          </div>
        ) : null}

        {problem && (source === 'snapshots' ? snapData.snapshots !== null : runs !== null && runs.length >= 2) ? (
          <p className="text-xs text-error" role="alert" data-testid="pnl-new-problem">
            {problem}
          </p>
        ) : null}

        <label className="flex items-start gap-2 rounded-lg border border-line bg-surface-sunken/40 px-3 py-2 text-sm text-fg" data-testid="pnl-new-factor">
          <input type="checkbox" checked={byFactor} onChange={e => setByFactor(e.target.checked)} className="mt-1" data-testid="pnl-new-by-factor" />
          <span>
            Split the market move by market object
            <span className="mt-0.5 block text-xs text-fg-muted">
              Each curve, surface, credit curve, FX spot or model that changed between the two snapshots is measured on its own: the trades in both are valued with only that
              change; what the changes do together is the cross term. Each change takes about one more valuation, so at most {MAX_FACTORS} changes: with more, the report is
              refused and says how many changed.
            </span>
          </span>
        </label>
      </div>
    </Modal>
  );
}
