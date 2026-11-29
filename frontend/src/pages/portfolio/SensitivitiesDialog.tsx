// "Sensitivities": queue a sensitivity run of a book on a frozen market
// snapshot (the same snapshot picker and coverage check as "Value book"):
// mode per quote (one scenario per curve quote: a ladder by pillar) or
// parallel (one scenario per curve), the bump in basis points (default 1),
// and optionally only some curves. The curves offered are those the book's
// positions read on the snapshot, and the scenario count of the choice (with
// the cap) comes from `POST /v1/runs/sensitivity-preview` before anything is
// queued: a choice over the cap is shown, and refused, before starting.
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '../../components/ui/Button';
import ErrorBanner from '../../components/ui/ErrorBanner';
import { Field, inputClass } from '../../components/ui/Field';
import Modal from '../../components/ui/Modal';
import CoverageSnapshotPicker, { defaultSnapshotId, SnapshotIncompletePanel, useBookSnapshots, useBuildBookSnapshot } from '../../components/portfolio/CoverageSnapshotPicker';
import { unwrapResult } from '../../lib/api/apiError';
import { parseSnapshotIncomplete, type SnapshotCoverage } from '../../lib/api/snapshotCoverage';
import {
  createSensitivityRun,
  DEFAULT_BUMP_BP,
  MAX_BUMP_BP,
  parseTooManyScenarios,
  previewSensitivityRun,
  SENSITIVITY_MODES,
  type SensitivityMode,
  type SensitivityPreview,
} from '../../lib/api/sensitivities';
import { getAsOfDate } from '../../lib/asOfDate';

export interface SensitivityTarget {
  id: string;
  name: string;
  positions?: number | null;
}

/** The bump from the field: a non-zero number of basis points, at most MAX_BUMP_BP in size. */
export function parseBump(text: string): { value: number | null; error: string | null } {
  const t = text.trim();
  if (t === '') return { value: DEFAULT_BUMP_BP, error: null };
  const v = Number(t);
  if (!Number.isFinite(v) || v === 0) return { value: null, error: 'Bump: a non-zero number of basis points.' };
  if (Math.abs(v) > MAX_BUMP_BP) return { value: null, error: `Bump: at most ${MAX_BUMP_BP.toLocaleString('en-US')} bp in size.` };
  return { value: v, error: null };
}

/** Wait this long after the last change before asking for a new preview. */
export const PREVIEW_DEBOUNCE_MS = 250;

/**
 * The preview of the current choice (re-asked when the snapshot, mode, bump or
 * curve choice changes). `curveIds` null = every curve the book uses.
 */
export function useSensitivityPreview(
  bookId: string,
  snapshotId: string,
  mode: SensitivityMode,
  bumpBp: number,
  curveIds: string[] | null,
): { preview: SensitivityPreview | null; loading: boolean; error: unknown } {
  const [preview, setPreview] = useState<SensitivityPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const key = curveIds === null ? '*' : [...curveIds].sort().join(',');
  useEffect(() => {
    if (!snapshotId) {
      setPreview(null);
      return;
    }
    let live = true;
    setLoading(true);
    const timer = setTimeout(async () => {
      const ids = key === '*' ? null : key ? key.split(',') : [];
      const res = await previewSensitivityRun({ book_id: bookId, market_snapshot_id: snapshotId, bump_bp: bumpBp, mode, curve_ids: ids }, { quiet: true });
      if (!live) return;
      if (res.ok) {
        setPreview(res.data);
        setError(null);
      } else {
        setError(res);
      }
      setLoading(false);
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [bookId, snapshotId, mode, bumpBp, key]);
  // A new snapshot: the old preview's curves no longer apply.
  useEffect(() => setPreview(null), [snapshotId]);
  return { preview, loading, error };
}

export default function SensitivitiesDialog({ book, onClose }: { book: SensitivityTarget; onClose: () => void }) {
  const navigate = useNavigate();
  const snapData = useBookSnapshots(book.id);
  const [snapshotId, setSnapshotId] = useState('');
  const [coverage, setCoverage] = useState<SnapshotCoverage | null>(null);
  const [allowPartial, setAllowPartial] = useState(false);
  const [mode, setMode] = useState<SensitivityMode>('per_quote');
  const [bump, setBump] = useState(String(DEFAULT_BUMP_BP));
  const [onlySome, setOnlySome] = useState(false);
  const [curveIds, setCurveIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (snapData.snapshots && !snapshotId) setSnapshotId(defaultSnapshotId(snapData.snapshots, snapData.covering));
  }, [snapData.snapshots, snapData.covering, snapshotId]);
  useEffect(() => {
    setAllowPartial(false);
    setError(null);
    setCurveIds([]);
  }, [snapshotId]);
  useEffect(() => setError(null), [mode, bump, onlySome, curveIds]);
  const { build, building } = useBuildBookSnapshot(book.name, snapData, setSnapshotId);

  const bumpParsed = parseBump(bump);
  // Only these curves with none ticked: preview every curve (for the list), count nothing.
  const previewIds = onlySome && curveIds.length ? curveIds : null;
  const { preview, loading: previewLoading, error: previewError } = useSensitivityPreview(book.id, snapshotId, mode, bumpParsed.value ?? DEFAULT_BUMP_BP, previewIds);
  const curves = preview?.curves ?? null;
  const overLimit = !!preview && !preview.within_limit && !(onlySome && curveIds.length === 0);
  const curveError = onlySome && curveIds.length === 0 ? 'Choose at least one curve, or untick “Only these curves”.' : null;
  const fieldError = bumpParsed.error ?? curveError;
  const incomplete = coverage !== null && !coverage.complete;
  const blockedByCoverage = incomplete && !allowPartial;
  const refusal = parseSnapshotIncomplete(error);
  const tooMany = parseTooManyScenarios(error);
  const refusedAsOf = snapData.snapshots?.find(x => x.id === (refusal?.snapshotId ?? snapshotId))?.as_of ?? getAsOfDate();
  const chosenNames = useMemo(() => new Set(curveIds), [curveIds]);

  const submit = async (partial = allowPartial) => {
    if (!snapshotId || fieldError || overLimit || bumpParsed.value === null || (incomplete && !partial)) return;
    setBusy(true);
    setError(null);
    try {
      const run = unwrapResult(
        await createSensitivityRun({
          book_id: book.id,
          market_snapshot_id: snapshotId,
          bump_bp: bumpParsed.value,
          mode,
          curve_ids: onlySome ? curveIds : null,
          allow_partial: partial,
        }),
      );
      navigate(`/portfolio/runs/${encodeURIComponent(run.id)}`);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const toggleCurve = (id: string) => setCurveIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));

  return (
    <Modal
      title={`Sensitivities · ${book.name}`}
      onClose={onClose}
      testId="sensitivities-dialog"
      width="max-w-xl"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy || !snapshotId || !!fieldError || blockedByCoverage || overLimit} data-testid="sensitivities-submit">
            {busy ? 'Queuing…' : allowPartial ? 'Run anyway (partial)' : 'Run sensitivities'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p>
          Values the book on a frozen snapshot, then again with each curve quote bumped: each trade's delta is the bumped NPV minus the base NPV, in the trade's currency.
          {book.positions != null ? (
            <span className="block pt-1 text-xs text-fg-muted" data-testid="sensitivities-positions">
              {book.positions.toLocaleString('en-US')} {book.positions === 1 ? 'position' : 'positions'} with the sub-books.
            </span>
          ) : null}
        </p>
        {tooMany ? (
          <div className="rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-sm" role="alert" data-testid="sensitivities-too-many">
            <p className="font-medium text-warn">
              Too many quotes to bump
              {tooMany.count != null ? `: ${tooMany.count.toLocaleString('en-US')}` : ''}
              {tooMany.curves != null ? ` over ${tooMany.curves.toLocaleString('en-US')} ${tooMany.curves === 1 ? 'curve' : 'curves'}` : ''}
              {tooMany.cap != null ? ` (the limit is ${tooMany.cap.toLocaleString('en-US')})` : ''}.
            </p>
            <p className="mt-1 text-xs text-fg">{tooMany.message}</p>
            <p className="mt-1 text-xs text-fg-muted">Choose fewer curves, or a parallel shift (one bump per curve).</p>
          </div>
        ) : refusal ? (
          <SnapshotIncompletePanel
            refusal={refusal}
            partialLabel="Run anyway (partial)"
            onPartial={() => void submit(true)}
            onBuild={() => void build(refusedAsOf)}
            buildAsOf={refusedAsOf}
            building={building}
            busy={busy}
            testId="sensitivities-incomplete"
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
          recheckKey={refusal ? 'refused' : 'ok'}
          id="sensitivities-snapshot"
          testId="sensitivities-snapshot"
        />
        {incomplete ? (
          <label className="flex items-start gap-2 rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-fg" data-testid="sensitivities-partial">
            <input type="checkbox" checked={allowPartial} onChange={e => setAllowPartial(e.target.checked)} className="mt-0.5" data-testid="sensitivities-allow-partial" />
            <span>
              Run anyway (partial): the positions that use market data missing from the snapshot are left out, the others are included.
            </span>
          </label>
        ) : null}

        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-fg-muted">What to bump</legend>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {SENSITIVITY_MODES.map(m => (
              <label
                key={m.mode}
                className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm ${mode === m.mode ? 'border-accent bg-surface-sunken' : 'border-line'}`}
              >
                <input type="radio" name="sensitivity-mode" value={m.mode} checked={mode === m.mode} onChange={() => setMode(m.mode)} className="mt-1" data-testid={`sensitivities-mode-${m.mode}`} />
                <span>
                  <span className="font-medium text-fg">{m.label}</span>
                  <span className="block text-xs text-fg-muted">{m.help}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <Field label="Bump" unit="bp" htmlFor="sensitivities-bump" hint="Added to each bumped quote. Sensitivities are per this bump." error={bumpParsed.error ?? undefined}>
          <input id="sensitivities-bump" inputMode="decimal" value={bump} onChange={e => setBump(e.target.value)} className={inputClass} data-testid="sensitivities-bump" />
        </Field>

        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm text-fg">
            <input type="checkbox" checked={onlySome} onChange={e => setOnlySome(e.target.checked)} data-testid="sensitivities-only-some" />
            Only these curves
            <span className="text-xs text-fg-muted">(else every curve the book's trades use)</span>
          </label>
          {onlySome ? (
            <div className="max-h-48 overflow-y-auto rounded-lg border border-line bg-surface-sunken/40 p-2" data-testid="sensitivities-curves">
              {previewError && !curves ? <ErrorBanner error={previewError} title="Could not read the curves the book uses" /> : null}
              {curves === null && !previewError ? <p className="text-xs text-fg-muted">Reading the curves the book uses…</p> : null}
              {curves?.length === 0 ? <p className="text-xs text-fg-muted">The book's positions read no curve of this snapshot.</p> : null}
              {curves?.map(c => (
                <label key={c.curve_id} className="flex items-center gap-2 py-0.5 text-xs text-fg" data-testid="sensitivities-curve-row">
                  <input type="checkbox" checked={chosenNames.has(c.curve_id)} onChange={() => toggleCurve(c.curve_id)} data-testid="sensitivities-curve" data-curve-name={c.curve_name ?? c.curve_id} />
                  <span className="min-w-0 flex-1 truncate">
                    {c.curve_name ?? c.curve_id.slice(0, 8)}
                    {c.currency ? <span className="text-fg-muted"> · {c.currency}</span> : null}
                  </span>
                  <span className="shrink-0 text-fg-muted" title="Quotes of the curve (some may not be bumpable) and the positions that use it">
                    {c.points} {c.points === 1 ? 'quote' : 'quotes'}
                    {c.refused ? `, ${c.refused} not bumpable` : ''} · {c.positions.toLocaleString('en-US')} positions
                  </span>
                </label>
              ))}
            </div>
          ) : null}
          {onlySome ? (
            <p className="text-[11px] text-fg-muted">The curves the book's positions read on this snapshot.</p>
          ) : null}
          {curveError ? (
            <p className="text-xs text-error" role="alert" data-testid="sensitivities-field-error">
              {curveError}
            </p>
          ) : null}
        </div>

        <PreviewLine preview={preview} loading={previewLoading} error={previewError} none={onlySome && curveIds.length === 0} parallel={mode === 'parallel'} />
      </div>
    </Modal>
  );
}

/** How many quotes (or curves) the choice bumps, with the limit, or why it is over the limit. */
function PreviewLine({ preview, loading, error, none, parallel }: { preview: SensitivityPreview | null; loading: boolean; error: unknown; none: boolean; parallel: boolean }) {
  if (none) return null;
  if (error && !preview) return <ErrorBanner error={error} title="Could not count the quotes to bump" />;
  if (!preview)
    return (
      <p className="text-xs text-fg-muted" role="status" data-testid="sensitivities-preview-loading">
        Counting the quotes to bump…
      </p>
    );
  const n = (v: number) => v.toLocaleString('en-US');
  const selected = (preview.curves ?? []).filter(c => c.selected);
  const positions = selected.reduce((m, c) => Math.max(m, c.positions), 0);
  const text = (
    <>
      {parallel
        ? `${n(preview.scenarios)} ${preview.scenarios === 1 ? 'curve' : 'curves'} to shift`
        : `${n(preview.scenarios)} ${preview.scenarios === 1 ? 'quote' : 'quotes'} to bump over ${n(selected.length)} ${selected.length === 1 ? 'curve' : 'curves'}`}
      {preview.refused ? ` (${n(preview.refused)} cannot be bumped)` : ''}, limit {n(preview.limit)}.
    </>
  );
  if (!preview.within_limit)
    return (
      <div className="rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-sm" role="alert" data-testid="sensitivities-preview-over">
        <p className="font-medium text-warn" data-testid="sensitivities-preview">
          Too many to bump: {text}
        </p>
        <p className="mt-1 text-xs text-fg-muted">Choose fewer curves, or a parallel shift (one bump per curve).</p>
      </div>
    );
  return (
    <p className={`text-xs ${loading ? 'text-fg-muted' : 'text-fg-secondary'}`} data-testid="sensitivities-preview" data-scenarios={preview.scenarios}>
      {text}
      {positions ? <span className="text-fg-muted"> Up to {n(positions)} positions use a chosen curve.</span> : null}
    </p>
  );
}
