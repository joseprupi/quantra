import type { ChangeEvent, RefObject } from 'react';
import type { VolSurfaceSpec } from '../../../lib/storage/volSurfaces';
import { DuplicateIcon, ExportIcon, ImportIcon, listStyles, NewIcon, TrashButton } from '../../../components/lists/listStyles';
import { unsupportedSurfaceReason } from './helpers';

/** Import / Export All / New Surface actions shown above the surface list. */
export function SurfaceListToolbar({
  fileInputRef,
  volSurfaces,
  handleImportSurfaces,
  handleExportAllSurfaces,
  onCreateSurface,
}: {
  fileInputRef: RefObject<HTMLInputElement>;
  volSurfaces: VolSurfaceSpec[];
  handleImportSurfaces: (event: ChangeEvent<HTMLInputElement>) => void;
  handleExportAllSurfaces: () => void;
  onCreateSurface: () => void;
}) {
  const handleCreateSurface = onCreateSurface;
  return (
    <div className="flex flex-wrap gap-2">
      <input ref={fileInputRef} type="file" accept=".json" onChange={handleImportSurfaces} className="hidden" />
      <button onClick={() => fileInputRef.current?.click()} className={listStyles.secondaryButton}>
        <ImportIcon />
        Import
      </button>
      {volSurfaces.length > 0 && (
        <button onClick={handleExportAllSurfaces} className={listStyles.secondaryButton}>
          <ExportIcon />
          Export All
        </button>
      )}
      <button onClick={() => handleCreateSurface()} className={listStyles.primaryNewButton}>
        <NewIcon />
        New Surface
      </button>
    </div>
  );
}

/** The stored surfaces as cards: open, duplicate, delete. */
export default function SurfaceList({
  volSurfaces,
  openSurface,
  handleDuplicateSurface,
  handleDeleteSurface,
  onCreateSurface,
}: {
  volSurfaces: VolSurfaceSpec[];
  openSurface: (surface: VolSurfaceSpec) => void;
  handleDuplicateSurface: (surface: VolSurfaceSpec) => void;
  handleDeleteSurface: (surface: VolSurfaceSpec) => void;
  onCreateSurface?: () => void;
}) {
  return (
    volSurfaces.length === 0 ? (
      <div className="bg-surface-raised border border-line rounded-xl p-10 text-center">
        <h3 className="text-lg font-medium text-fg mb-2">No surfaces yet</h3>
        <p className="text-fg-muted">Create one with New surface, or import a JSON export.</p>
        {onCreateSurface ? (
          <button type="button" onClick={onCreateSurface} className="mt-4 px-3.5 py-2 text-sm font-medium rounded-lg bg-accent text-accent-fg hover:bg-accent-hover">
            + New surface
          </button>
        ) : null}
      </div>
    ) : (
      <div className="space-y-3">
        {volSurfaces.map(surface => {
          const rows = surface.axes_expiries?.length
            || surface.expiries?.length
            || surface.grid?.length
            || 0;
          const cols = surface.axes_tenors?.length
            || surface.tenors?.length
            || surface.grid?.[0]?.length
            || 0;
          return (
            <div
              key={surface.id}
              className={listStyles.listCard}
              onClick={() => openSurface(surface)}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <h3 className="text-lg font-medium text-fg hover:text-accent transition-colors">{surface.id}</h3>
                    <span className="px-2 py-0.5 text-xs font-medium bg-surface-sunken text-fg-muted rounded">
                      {surface.payload_type === 'BlackVolSpec' ? 'Equity (Black)' : 'Swaption'}
                    </span>
                    {surface.payload_type !== 'BlackVolSpec' ? (
                      <span className="px-2 py-0.5 text-xs font-medium bg-surface-sunken text-fg-muted rounded">
                        {surface.base?.volatility_type || 'Normal'}
                      </span>
                    ) : null}
                    {unsupportedSurfaceReason(surface) && (
                      <span
                        className="px-2 py-0.5 text-xs font-medium bg-warn-tint text-warn border border-warn-line rounded"
                        title={unsupportedSurfaceReason(surface) || undefined}
                      >
                        not supported by the vol tools
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-4 text-xs text-fg-muted">
                    <span>Shape: <span className="font-mono">{surface.base?.shape || 'Constant'}</span></span>
                    <span>Grid: <span className="font-mono">{rows} x {cols}</span></span>
                  </div>
                </div>
                <div className="flex gap-1">
                  <button
                    onClick={(e) => { e.stopPropagation(); handleDuplicateSurface(surface); }}
                    className={listStyles.duplicateButton}
                    title="Duplicate"
                    aria-label={`Duplicate ${surface.id}`}
                  >
                    <DuplicateIcon />
                  </button>
                  <button
                    onClick={(e) => { e.stopPropagation(); handleDeleteSurface(surface); }}
                    className={listStyles.deleteButton}
                    title="Delete"
                    aria-label={`Delete ${surface.id}`}
                  >
                    <TrashButton />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    )
  );
}
