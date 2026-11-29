import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import BackLink from '../../../components/ui/BackLink';
import { entityUi, getBackLabel } from '../../../components/ui/entityUi';
import PricingTraceLink from '../../../components/products/PricingTraceLink';
import type { VolSurfaceSpec } from '../../../lib/storage/volSurfaces';
import { formatRelativeTime } from './format';

/**
 * "Sampled Xs ago", refreshed every 5 s by its own timer: the tick re-renders
 * this text only, not the vol workbench page (a page-wide tick redrew every
 * plotly chart and reset the user's zoom).
 */
export function SampledAgo({ at }: { at: number }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((x) => x + 1), 5000);
    return () => clearInterval(id);
  }, [at]);
  return <>Sampled {formatRelativeTime(at)}</>;
}

/**
 * Editor header: back to the list, the sampled-status pill, the trace link,
 * the Edit / Sampler toggle and the working surface (draft name + Save).
 */
export default function EditorHeaderBar({
  onBack,
  savedUuid,
  selectedSurface,
  draftSurface,
  draftName,
  setDraftName,
  handleSaveDraft,
  loading,
  lastSampleAt,
  resultErrors,
  requestId,
  viewMode,
  setViewMode,
  dirty,
  onSaveSurface,
  onRevertSurface,
}: {
  dirty: boolean;
  onSaveSurface: () => void;
  onRevertSurface: () => void;
  onBack: () => void;
  /** Server row id of the saved surface (the "Open in Vol surfaces" link). */
  savedUuid?: string;
  selectedSurface: VolSurfaceSpec | null;
  draftSurface: VolSurfaceSpec | null;
  draftName: string;
  setDraftName: (name: string) => void;
  handleSaveDraft: () => Promise<unknown>;
  loading: boolean;
  lastSampleAt: number | null;
  resultErrors: string[];
  requestId: string | undefined;
  viewMode: 'edit' | 'sampler';
  setViewMode: (mode: 'edit' | 'sampler') => void;
}) {
  const surfaceUi = entityUi.surface;
  return (
    <div className="mb-4 flex items-center justify-between gap-3 flex-wrap">
      <BackLink
        onClick={onBack}
        label={getBackLabel(surfaceUi.plural)}
      />
      {selectedSurface && (
        <div className="flex items-center gap-3 flex-wrap">
          {/* Sampled-status pill: shows whether the Sampler view is
              fresh, stale, or empty. Visible in BOTH modes so an
              editing user can tell at a glance whether their cached
              sampler output reflects their current edits. */}
          <div
            className="text-[11px] px-2 py-1 rounded border border-line bg-surface-raised text-fg-secondary"
            title={lastSampleAt ? `Last sample at ${new Date(lastSampleAt).toLocaleTimeString()}` : 'Press Sample to compute the surface output.'}
          >
            {loading
              ? <><span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-500 mr-1.5 align-middle animate-pulse" />Sampling…</>
              : lastSampleAt
                ? <>
                    <span className={`inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle ${resultErrors.length > 0 ? 'bg-red-500' : 'bg-emerald-500'}`} />
                    <SampledAgo at={lastSampleAt} />
                    {resultErrors.length > 0 && <span className="ml-1 text-error">• {resultErrors.length} err</span>}
                  </>
                : <><span className="inline-block w-1.5 h-1.5 rounded-full bg-[#a3a3a3] mr-1.5 align-middle" />No sample yet</>}
          </div>
          {/* Trace doorway for the most recent sample — same
              affordance the product pricing pages carry (dev-gated
              inside PricingTraceLink). One click from the sampler to
              the /investigate pipeline logs for this request. */}
          <PricingTraceLink requestId={requestId} />
          {/* Two-mode segmented control. Replaces the prior side-by-
              side 4/8 column grid so each view gets full canvas. */}
          <div className="inline-flex rounded-lg border border-line-strong overflow-hidden text-xs">
            <button
              type="button"
              onClick={() => setViewMode('edit')}
              aria-pressed={viewMode === 'edit'}
              className={`px-3 py-1.5 ${viewMode === 'edit' ? 'bg-accent text-accent-fg' : 'bg-surface-raised text-fg-secondary hover:bg-surface-sunken'}`}
            >
              ✎ Edit
            </button>
            <button
              type="button"
              onClick={() => setViewMode('sampler')}
              aria-pressed={viewMode === 'sampler'}
              className={`px-3 py-1.5 border-l border-line-strong ${viewMode === 'sampler' ? 'bg-accent text-accent-fg' : 'bg-surface-raised text-fg-secondary hover:bg-surface-sunken'}`}
            >
              ▶ Sampler
            </button>
          </div>
          {draftSurface ? (
            <div className="text-xs text-fg-muted flex items-center gap-2">
              <span>Working on:</span>
              <input
                type="text"
                value={draftName}
                onChange={e => setDraftName(e.target.value)}
                placeholder="Surface name"
                aria-label="Surface name"
                className="px-2 py-1 border border-line-strong rounded text-xs w-44 bg-surface-raised text-fg"
              />
              <span className="px-1.5 py-0.5 rounded bg-warn-tint border border-warn-line text-warn">unsaved</span>
              <button
                type="button"
                onClick={() => { void handleSaveDraft(); }}
                className="px-2.5 py-1 text-xs font-medium bg-accent text-accent-fg rounded hover:bg-accent-hover"
              >
                Save surface
              </button>
            </div>
          ) : (
            <div className="text-xs text-fg-muted flex items-center gap-2">
              <span>
                Working on: <span className="font-medium text-fg">{selectedSurface.id}</span>
              </span>
              {dirty ? (
                <>
                  <span className="px-1.5 py-0.5 rounded border border-warn-line bg-warn-tint text-warn" data-testid="surface-unsaved">unsaved changes</span>
                  <button type="button" onClick={onRevertSurface} className="px-2.5 py-1 text-xs font-medium border border-line-strong rounded text-fg-secondary hover:text-fg">
                    Discard
                  </button>
                  <button type="button" onClick={onSaveSurface} className="px-2.5 py-1 text-xs font-medium bg-accent text-accent-fg rounded hover:bg-accent-hover" data-testid="surface-save">
                    Save surface
                  </button>
                </>
              ) : (
                <span className="px-1.5 py-0.5 rounded border border-ok-line bg-ok-tint text-ok">saved</span>
              )}
              {savedUuid ? (
                <Link to={`/vol-surfaces/${encodeURIComponent(savedUuid)}`} className="text-info underline" data-testid="surface-open-in-list">
                  Open in Vol surfaces
                </Link>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Error (with its trace link), request note and per-result errors. */
export function WorkbenchAlerts({
  error,
  requestId,
  requestNote,
  resultErrors,
}: {
  error: string | null;
  requestId: string | undefined;
  requestNote: string | null;
  resultErrors: string[];
}) {
  return (
    <>
      {error && (
        <div className="mb-4 p-3 bg-error-tint border border-error-line rounded-lg text-error">
          <div className="text-sm">{error}</div>
          {/* A failed sample is exactly when the pipeline logs matter —
              expose the same trace doorway as on a success. */}
          {requestId && (
            <div className="mt-2">
              <PricingTraceLink requestId={requestId} />
            </div>
          )}
        </div>
      )}
      {requestNote && <div className="mb-4 p-3 text-sm bg-warn-tint border border-warn-line rounded-lg text-warn">{requestNote}</div>}
      {resultErrors.length > 0 && (
        <div className="mb-4 p-3 text-sm bg-error-tint border border-error-line rounded-lg text-error space-y-1">
          {resultErrors.map((msg, i) => <div key={`${msg}-${i}`}>{msg}</div>)}
        </div>
      )}
    </>
  );
}
