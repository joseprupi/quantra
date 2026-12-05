import NotFoundState from '../../../components/entity/NotFoundState';
import RecentlyDeleted from '../../../components/entity/RecentlyDeleted';
/**
 * IR Vol Sampler / Vol Workbench.
 *
 * The page composes:
 *   - useVolSurfaceSelection: stored surfaces, the working surface (or an
 *     unsaved draft), surface type / swaption kind, surface CRUD
 *   - useVolPricingInputs:    curve set, curves, indices, swap index and its
 *                             conventions
 *   - useSamplerConfig:       the sampling definition (grids, presets, axis)
 *   - useVolSampler:          runs /v1/vol-surfaces/sample, holds the result
 *   - useSampleViews:         probe / slice / units state and the derived views
 * and renders the surface list, or the editor (Edit view: surface editor +
 * sampling definition; Sampler view: result tabs).
 *
 * Both areas run the same pipeline (1 Input → 2 Fit / edit → 3 Surface →
 * 4 Validate → 5 Save, pipeline/), with the same surface viewer and residual
 * summary: the swaption area (default) from a quote cube
 * (swaption/pipeline/SwaptionPipeline), the equity area (`?area=equity`)
 * from option quotes (equity/EquityVolWorkbench). Under the swaption
 * pipeline, the saved swaption surfaces: opening one (`?surface=<id>`) shows
 * its editor and "Sample at my own grid" (the sampler above).
 */
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import PageShell from '../../../components/ui/PageShell';
import LeaveGuard from '../../../components/entity/LeaveGuard';
import { useListLifecycle } from '../../../components/entity/useListLifecycle';
import HistoryPanel from '../../../components/products/HistoryPanel';
import { getVolSurfaces, refreshVolSurfaces, restoreVolSurface, volSurfaceUuid, type VolSurfaceSpec } from '../../../lib/storage/volSurfaces';
import { downloadJson, slugFileName } from '../../../lib/download';
import { useAsOfDate } from '../../../hooks/useAsOfDate';
import EditorHeaderBar, { WorkbenchAlerts } from './EditorHeaderBar';
import SurfaceList, { SurfaceListToolbar } from './SurfaceList';
import SurfacePickerFields from './SurfacePickerFields';
import EquityBlackEditor from './equity/EquityBlackEditor';
import EquityVolWorkbench from './equity/EquityVolWorkbench';
import { normalizeStrikeGrid } from './format';
import SamplerResults from './sampler/SamplerResults';
import SamplerRunControls from './sampler/SamplerRunControls';
import SamplingAxesFields from './sampler/SamplingAxesFields';
import SamplingSetupFields from './sampler/SamplingSetupFields';
import { useSampleViews } from './sampler/useSampleViews';
import { useSamplerConfig } from './sampler/useSamplerConfig';
import { useVolSampler } from './sampler/useVolSampler';
import SwaptionEditor from './swaption/SwaptionEditor';
import SwaptionPipeline from './swaption/pipeline/SwaptionPipeline';
import type { SurfaceType } from './types';
import { VOL_WORKBENCH_AREA_CLASS } from './theme';
import { useQuoteIdOptions } from './useQuoteIdOptions';
import { useVolPricingInputs } from './useVolPricingInputs';
import { inferSwaptionKindFromSurface, useVolSurfaceSelection } from './useVolSurfaceSelection';

type Area = 'sampler' | 'equity';

export default function VolWorkbench() {
  const [searchParams, setSearchParams] = useSearchParams();
  const area: Area = searchParams.get('area') === 'equity' ? 'equity' : 'sampler';
  const setArea = (next: Area) => {
    const params = new URLSearchParams(searchParams);
    if (next === 'equity') params.set('area', 'equity');
    else {
      params.delete('area');
      params.delete('vol_surface');
      params.delete('step');
    }
    params.delete('surface');
    setSearchParams(params);
  };
  // The open surface lives in the address (?surface=<id>, ?surface=new), so
  // reload and browser Back/Forward work like any other editor.
  const surfaceParam = area === 'sampler' ? searchParams.get('surface') : null;
  // Set before a navigation that follows a save (the guard must not ask).
  const navAllowed = useRef(false);
  useEffect(() => {
    navAllowed.current = false;
  }, [surfaceParam]);
  const setSurfaceParam = (id: string | null) => {
    const params = new URLSearchParams(searchParams);
    if (id) params.set('surface', id);
    else params.delete('surface');
    setSearchParams(params);
  };
  const { asOfDate } = useAsOfDate();
  const [error, setError] = useState<string | null>(null);

  // Errors of surface edits (no request id); sampling errors keep theirs.
  const [surfaceError, setSurfaceError] = useState<string | null>(null);
  const selection = useVolSurfaceSelection({ asOfDate, setError: setSurfaceError });
  const {
    volSurfaces,
    draftSurface,
    surfaceType,
    swaptionKind,
    setSwaptionKind,
    selectedSurface,
    showSurfaceList,
    setShowSurfaceList,
    listNotice,
  } = selection;
  const pricing = useVolPricingInputs({ selectedSurfaceShape: selectedSurface?.base?.shape, swaption: surfaceType === 'Swaption' });
  const quoteIdOptions = useQuoteIdOptions();
  const config = useSamplerConfig({ surfaceType, selectedSurface, volSurfaces, volId: selection.volId });
  const { outputMode, setOutputMode, strikeAxis, setStrikeAxis, spreadAxisSupported } = config;
  const sampler = useVolSampler({
    asOfDate,
    surface: {
      selectedSurface,
      volId: selection.volId,
      draftActive: draftSurface !== null,
      surfaceType,
      swaptionKind,
      setVolSurfaces: selection.setVolSurfaces,
    },
    pricing,
    config,
    setError,
  });
  const { sample, viewMode } = sampler;
  const views = useSampleViews({
    asOfDate,
    sample,
    baseline: sampler.baseline,
    lastRequest: sampler.lastRequest,
    selectedSurface,
    surfaceType,
    strikes: config.strikes,
    strikeAxis,
  });
  const { sliceMode, setSliceMode } = views;

  // A surface saved from the workbench records the market it was fitted on:
  // sample it on that curve set, float index and curves (not on whichever set
  // the page would start on), the same market as Validate from the list.
  useEffect(() => {
    const prov = (selectedSurface as unknown as { provenance?: Record<string, unknown> } | undefined)?.provenance;
    if (!prov || surfaceType !== 'Swaption') return;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    if (!str(prov.curve_set_id)) return;
    pricing.restoreMarket({
      curveSetId: str(prov.curve_set_id),
      floatIndexId: str(prov.float_index_id),
      discountingCurveId: str(prov.discounting_curve_id),
      forwardingCurveId: str(prov.forwarding_curve_id),
    });
  }, [selectedSurface?.id, surfaceType]);

  // Keep the editor consistent with the working surface: swaption kind from
  // its shape, an absolute strike axis unless spreads are supported, and the
  // equity cube / slice modes.
  useEffect(() => {
    if (!selectedSurface) return;
    if (surfaceType === 'Swaption') {
      const inferred = inferSwaptionKindFromSurface(selectedSurface);
      if (swaptionKind !== inferred) {
        setSwaptionKind(inferred);
      }
    }
    if (strikeAxis !== 'AbsoluteStrike' && !spreadAxisSupported) {
      setStrikeAxis('AbsoluteStrike');
    }
    if (surfaceType === 'EquityBlack' && outputMode !== 'Cube') {
      setOutputMode('Cube');
    }
    if (surfaceType === 'EquityBlack' && sliceMode === 'Expiry') {
      setSliceMode('Term');
    }
  }, [selectedSurface?.id, surfaceType, outputMode, strikeAxis, swaptionKind, sliceMode]);

  const openSurface = (surface: VolSurfaceSpec) => {
    const inferredType = selection.openSurface(surface);
    if (inferredType === null) return;
    if (inferredType === 'EquityBlack') {
      setStrikeAxis('AbsoluteStrike');
      setOutputMode('Cube');
      const preferredStrikes = normalizeStrikeGrid(
        (surface.price_strikes && surface.price_strikes.length > 0)
          ? surface.price_strikes
          : ((surface.strikes && surface.strikes.length > 0) ? surface.strikes : [80, 90, 100, 110, 120])
      );
      config.setStrikeGrid(preferredStrikes);
    }
    setError(null);
    setSurfaceError(null);
    sampler.resetSample();
  };

  const handleCreateSurface = (nextType?: SurfaceType) => {
    selection.startDraft(nextType || surfaceType);
    setError(null);
    setSurfaceError(null);
    sampler.resetSample();
  };

  // ?surface= names a surface by its business id; a server row id (links
  // from the Vol surfaces page, snapshots) opens the same surface.
  const findSurface = (key: string) =>
    volSurfaces.find((v) => v.id === key) ?? volSurfaces.find((v) => volSurfaceUuid(v.id) === key);

  // The list is known to be complete once a refresh has answered; only then
  // can an unknown ?surface= be called "not found".
  const [surfacesLoaded, setSurfacesLoaded] = useState(false);
  useEffect(() => {
    let alive = true;
    void refreshVolSurfaces()
      .then(() => {
        if (!alive) return;
        selection.setVolSurfaces(getVolSurfaces());
        setSurfacesLoaded(true);
      })
      .catch(() => alive && setSurfacesLoaded(true));
    return () => {
      alive = false;
    };
  }, []);
  const missingSurface =
    area === 'sampler' && surfacesLoaded && !!surfaceParam && surfaceParam !== 'new' && !findSurface(surfaceParam);

  // Follow the address: open the surface it names, start a draft for "new",
  // or show the list.
  useEffect(() => {
    if (area !== 'sampler') return;
    if (!surfaceParam) {
      if (!showSurfaceList) {
        selection.discardDraft();
        setShowSurfaceList(true);
      }
      return;
    }
    if (surfaceParam === 'new') {
      if (!draftSurface) handleCreateSurface();
      return;
    }
    if (!showSurfaceList && !draftSurface && selection.volId === surfaceParam) return;
    const surface = findSurface(surfaceParam);
    if (surface && surface.id !== surfaceParam) {
      // Opened by row id: keep the business id in the address.
      setSearchParams((prev) => {
        const params = new URLSearchParams(prev);
        params.set('surface', surface.id);
        return params;
      }, { replace: true });
      return;
    }
    if (surface) openSurface(surface);
  }, [surfaceParam, volSurfaces, area]);

  const lc = useListLifecycle<VolSurfaceSpec>({
    thing: 'vol surface',
    getId: (v) => volSurfaceUuid(v.id) ?? v.id,
    getName: (v) => v.id,
    rows: volSurfaces,
    remove: (v) => selection.handleDeleteSurface(v),
    restore: async (uuid) => {
      await restoreVolSurface(uuid);
      selection.setVolSurfaces(await refreshVolSurfaces());
    },
    duplicate: async (v, name) => {
      const taken = new Set(volSurfaces.map((x) => x.id));
      let id = name;
      for (let n = 2; taken.has(id); n += 1) id = `${v.id} (copy ${n})`;
      await selection.handleDuplicateSurface(v, id);
    },
    export: (v) => downloadJson(slugFileName(v.id), [v]),
    onChanged: () => {
      void refreshVolSurfaces().then((rows) => selection.setVolSurfaces([...rows]));
    },
  });
  const rowAction = (label: string) => (v: VolSurfaceSpec) => lc.actions.find((a) => a.label === label)?.onSelect(v);
  const draftDirty = draftSurface !== null && (selection.draftTouched || selection.draftName.trim() !== '');
  const unsaved = selection.surfaceDirty || draftDirty;
  const savedUuid = !draftSurface && selectedSurface ? volSurfaceUuid(selectedSurface.id) : undefined;

  const probeCell = async (expiryIdx: number, tenorIdx: number) => {
    config.setSliceExpiryIndex(expiryIdx);
    config.setSliceTenorIndex(tenorIdx);
    views.setProbeExpiryIdx(expiryIdx);
    views.setProbeTenorIdx(tenorIdx);
  };
  const onHeatmapCellClick = (i: number, j: number) => {
    if (surfaceType === 'EquityBlack') {
      views.setProbeExpiryIdx(i);
      views.setSelectedStrikeIdx(j);
    } else {
      probeCell(i, j);
    }
  };

  return (
    <PageShell title={area === 'equity' ? 'Equity vol from option quotes · Vol workbench' : selectedSurface && !showSurfaceList ? `${draftSurface ? 'New surface' : selectedSurface.id} · Vol workbench` : 'Vol workbench'} width="full" className={VOL_WORKBENCH_AREA_CLASS}>
      <div data-testid="vol-workbench-area">
      <LeaveGuard when={unsaved} includeSearch allowed={navAllowed} />
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm" role="tablist" aria-label="Workbench area">
          <button type="button" role="tab" aria-selected={area === 'sampler'} data-testid="vol-area-sampler" className={`px-3 py-1.5 rounded-lg border ${area === 'sampler' ? 'bg-accent text-accent-fg border-accent' : 'bg-surface-raised border-line text-fg-secondary'}`} onClick={() => setArea('sampler')}>
            Swaption
          </button>
          <button type="button" role="tab" aria-selected={area === 'equity'} className={`px-3 py-1.5 rounded-lg border ${area === 'equity' ? 'bg-accent text-accent-fg border-accent' : 'bg-surface-raised border-line text-fg-secondary'}`} onClick={() => setArea('equity')} data-testid="vol-area-equity">
            Equity
          </button>
          <Link to="/vol-surfaces" className="ml-auto text-xs text-info hover:underline" data-testid="vol-workbench-all-surfaces">
            All saved surfaces →
          </Link>
        </div>
        {area === 'equity' && (
          <>
            <div className="mb-6">
              <h1 className="text-2xl font-semibold text-fg">Equity vol from option quotes</h1>
              <p className="text-fg-muted mt-1">The same five steps as swaption surfaces: input → fit → surface → validate → save, then price.</p>
            </div>
            <EquityVolWorkbench />
          </>
        )}
        {area === 'sampler' && showSurfaceList && !surfaceParam && (
          <div className="mb-8">
            <div className="mb-4">
              <h1 className="text-2xl font-semibold text-fg">Swaption vol from a quote cube</h1>
              <p className="text-fg-muted mt-1">Input → fit → surface → validate → save, the same five steps as equity surfaces. Every saved surface is listed under Volatility → Vol surfaces.</p>
            </div>
            <SwaptionPipeline />
          </div>
        )}
        {area === 'sampler' && (<>
        <div className="mb-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-xl font-semibold text-fg">{showSurfaceList ? 'Saved surfaces' : 'Vol workbench'}</h2>
              <p className="text-fg-muted mt-1">{showSurfaceList ? 'Open a surface to edit its grid or parameters and sample it at your own grid (cube, slices, diagnostics, compare, export).' : 'Edit the surface and sample it at your own grid: cube and slice results for exploration, diagnostics, compare, and export.'}</p>
            </div>
            {showSurfaceList && (
              <SurfaceListToolbar
                fileInputRef={selection.fileInputRef}
                volSurfaces={volSurfaces}
                handleImportSurfaces={selection.handleImportSurfaces}
                handleExportAllSurfaces={selection.handleExportAllSurfaces}
                onCreateSurface={() => setSurfaceParam('new')}
              />
            )}
          </div>
        </div>

        {showSurfaceList && listNotice && (
          <div className="mb-4 p-3 text-sm bg-warn-tint border border-warn-line rounded-lg text-warn" role="alert">{listNotice}</div>
        )}
        {showSurfaceList && missingSurface ? (
          <div className="mb-4">
            <NotFoundState
              title="Surface not found"
              message={`There is no vol surface “${surfaceParam}”. It may have been deleted (see Recently deleted below), or the link is wrong.`}
              backTo="/vol-workbench"
              backLabel="Back to vol surfaces"
            />
          </div>
        ) : null}
        {showSurfaceList ? lc.notices : null}
        {showSurfaceList ? (
          <SurfaceList
            volSurfaces={volSurfaces}
            openSurface={(surface) => setSurfaceParam(surface.id)}
            handleDuplicateSurface={rowAction('Duplicate')}
            handleDeleteSurface={rowAction('Delete…')}
            onCreateSurface={() => setSurfaceParam('new')}
          />
        ) : null}
        {showSurfaceList ? (
          <RecentlyDeleted
            entityPath="/v1/vol-surfaces"
            plural="surfaces"
            refreshKey={volSurfaces.length}
            onRestored={() => void refreshVolSurfaces().then((rows) => selection.setVolSurfaces([...rows]))}
          />
        ) : null}

        {!showSurfaceList && (
          <>
            <EditorHeaderBar
              onBack={() => setSurfaceParam(null)}
              savedUuid={savedUuid}
              dirty={selection.surfaceDirty}
              onSaveSurface={() => { void selection.saveSelectedSurface(); }}
              onRevertSurface={selection.revertSelectedSurface}
              selectedSurface={selectedSurface}
              draftSurface={draftSurface}
              draftName={selection.draftName}
              setDraftName={selection.setDraftName}
              handleSaveDraft={async () => {
                const saved = await selection.handleSaveDraft();
                if (saved) navAllowed.current = true;
                if (saved) setSearchParams((prev) => {
                  const params = new URLSearchParams(prev);
                  params.set('surface', saved.id);
                  return params;
                }, { replace: true });
                return saved;
              }}
              loading={sampler.loading}
              lastSampleAt={sampler.lastSampleAt}
              resultErrors={sampler.resultErrors}
              requestId={sampler.requestId}
              viewMode={viewMode}
              setViewMode={sampler.setViewMode}
            />
            {surfaceError ? (
              <div className="mb-4 p-3 bg-error-tint border border-error-line rounded-lg text-sm text-error" role="alert" data-testid="surface-error">
                {surfaceError}
              </div>
            ) : null}
            <WorkbenchAlerts
              error={error}
              requestId={sampler.requestId}
              requestNote={sampler.requestNote}
              resultErrors={sampler.resultErrors}
            />
          </>
        )}

        {!showSurfaceList && (
          <div className="space-y-4">
            {/* Edit view: surface inputs + sampling configuration. Mounted
                only when viewMode === 'edit' so the Matrix2DEditor and the
                Sampling Definition form get the full page width. */}
            {viewMode === 'edit' && (
            <section className="bg-surface-raised border border-line rounded-xl p-4 space-y-4">
              <h2 className="text-sm font-semibold text-fg">Sampling Definition</h2>
              <SurfacePickerFields
                surfaceType={surfaceType}
                setSurfaceType={selection.setSurfaceType}
                volId={selection.volId}
                draftSurface={draftSurface}
                filteredVolSurfaces={selection.filteredVolSurfaces}
                onSelectStoredSurface={(id) => setSurfaceParam(id)}
              />
              {surfaceType === 'EquityBlack' && selectedSurface && (
                <EquityBlackEditor
                  selectedSurface={selectedSurface}
                  updateSelectedSurface={selection.updateSelectedSurface}
                />
              )}
              {surfaceType === 'Swaption' && (
                <SwaptionEditor
                  selection={selection}
                  pricing={pricing}
                  quoteIdOptions={quoteIdOptions}
                  asOfDate={asOfDate}
                  error={error}
                />
              )}
              <SamplingSetupFields
                config={config}
                pricing={pricing}
                surfaceType={surfaceType}
                selectedSurface={selectedSurface}
              />
              <SamplingAxesFields config={config} surfaceType={surfaceType} />
              <SamplerRunControls
                config={config}
                surfaceType={surfaceType}
                sample={sample}
                sampleVolStats={views.sampleVolStats}
                loading={sampler.loading}
                latencyMs={sampler.latencyMs}
                cacheHit={sampler.cacheHit}
                onSample={() => { void sampler.sampleCurrent({ autoFlipOnSuccess: true }); }}
                clearCache={sampler.clearCache}
              />
            </section>
            )}

            {/* Sampler view: full-width result tabs (heatmap, table,
                diagnostics, compare, export). Mounted only when viewMode
                === 'sampler' so the heatmap gets the entire page width.
                The "Re-sample" button avoids round-tripping back to Edit. */}
            {viewMode === 'sampler' && (
              <SamplerResults
                sampler={sampler}
                views={views}
                config={config}
                surfaceType={surfaceType}
                strikeAxis={strikeAxis}
                asOfDate={asOfDate}
                onCellClick={onHeatmapCellClick}
                onCubeProbeChange={(i, j) => {
                  views.setProbeExpiryIdx(i);
                  views.setProbeTenorIdx(j);
                  config.setSliceExpiryIndex(i);
                  config.setSliceTenorIndex(j);
                }}
                onEquityProbeChange={(i, k) => {
                  views.setProbeExpiryIdx(i);
                  views.setSelectedStrikeIdx(k);
                  config.setSliceExpiryIndex(i);
                }}
              />
            )}
          </div>
        )}
        {!showSurfaceList && savedUuid ? (
          <div className="mt-6">
            <HistoryPanel
              entityPath="/v1/vol-surfaces"
              entityId={savedUuid}
              restoreKeys={['name', 'kind', 'payload']}
              onRestored={() => {
                void refreshVolSurfaces().then((rows) => {
                  selection.setVolSurfaces([...rows]);
                  const reloaded = rows.find((v) => v.id === selectedSurface?.id);
                  if (reloaded) openSurface(reloaded);
                });
              }}
            />
          </div>
        ) : null}
        </>)}
      </div>
      {lc.dialog}
    </PageShell>
  );
}
