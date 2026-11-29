import { ChangeEvent, useEffect, useMemo, useRef, useState } from 'react';
import { deleteVolSurface, exportVolSurfaces, getVolSurfaces, importVolSurfaces, saveVolSurface, type VolSurfaceSpec } from '../../../lib/storage/volSurfaces';
import { stableStringify } from '../../../components/entity/stableStringify';
import { yearsToPeriod } from '../../../lib/storage/volSurfacePayload';
import type { Matrix2D, MatrixCell } from '../../../components/ui/Matrix2DEditor';
import { backfillSurfaceAxesFromLegacy, createDraftSurfaceSpec, seedSmileCubeSurface, unsupportedSurfaceReason, validateNewSurfaceName, type EditableSwaptionKind } from './helpers';
import { DEFAULT_SABR_CALIBRATE_STRIKES, SABR_PARAM_DEFAULTS, SABR_PARAM_FIELDS, SABR_PARAM_NAMES, shapeForKind, SABR_DEFAULT_TENORS, STANDARD_EXPIRIES, STANDARD_TENORS } from './constants';
import type { SurfaceType, SwaptionSurfaceKind } from './types';

export const surfaceMatchesType = (surface: VolSurfaceSpec, type: SurfaceType) => {
  if (type === 'Swaption') return (surface as any).payload_type === 'SwaptionVolSpec';
  return (surface as any).payload_type === 'BlackVolSpec';
};

export const inferSwaptionKindFromSurface = (surface: VolSurfaceSpec): SwaptionSurfaceKind => {
  const shape = surface.base?.shape;
  if (shape === 'SabrParams') return 'SabrParams';
  if (shape === 'SabrCalibrate') return 'SabrCalibrate';
  if (shape === 'SmileCube3D') return 'SmileCube';
  if (shape === 'AtmMatrix2D') return 'AtmMatrix';
  return 'Constant';
};

export const inferSurfaceTypeFromSurface = (surface: VolSurfaceSpec): SurfaceType => {
  if ((surface as any).payload_type === 'BlackVolSpec') return 'EquityBlack';
  return 'Swaption';
};

// Convert a possibly-heterogeneous MatrixCell grid (or undefined) to a dense
// (nRows × nCols) grid for SABR/AtmMatrix editors; missing cells default to
// `fallback` (NaN literal by default, 0.5 for β).
const seedMatrix = (
  src: MatrixCell[][] | undefined,
  nRows: number,
  nCols: number,
  fallback: number,
): Matrix2D => {
  const out: Matrix2D = [];
  for (let i = 0; i < nRows; i += 1) {
    const row: MatrixCell[] = [];
    for (let j = 0; j < nCols; j += 1) {
      const existing = src?.[i]?.[j];
      if (existing === undefined) {
        row.push(Number.isFinite(fallback) ? (fallback as MatrixCell) : (NaN as MatrixCell));
      } else {
        row.push(existing);
      }
    }
    out.push(row);
  }
  return out;
};

/**
 * The stored surfaces, the surface being worked on (a stored one or an
 * unsaved draft), the surface type / swaption kind, and every action that
 * creates, edits, saves, duplicates, imports or deletes a surface.
 *
 * Draft-first creation: "New surface" builds a LOCAL draft that lives only
 * in component state (clearly marked unsaved) and is persisted ONLY on the
 * first explicit Save (or implicitly by Calibrate, which needs a stored
 * surface). This keeps auto-named junk rows out of the database.
 *
 * Saved surfaces are edited in a working copy too: nothing is written until
 * Save (no write per keystroke), and opening a surface never writes.
 */
export function useVolSurfaceSelection({ asOfDate, setError }: { asOfDate: string; setError: (error: string | null) => void }) {
  const [volSurfaces, setVolSurfaces] = useState<VolSurfaceSpec[]>([]);
  const [draftSurface, setDraftSurface] = useState<VolSurfaceSpec | null>(null);
  const [draftName, setDraftName] = useState('');
  // The draft has been edited since it was created.
  const [draftTouched, setDraftTouched] = useState(false);
  const [surfaceType, setSurfaceType] = useState<SurfaceType>('Swaption');
  const [swaptionKind, setSwaptionKind] = useState<SwaptionSurfaceKind>('Constant');
  const [volId, setVolId] = useState('');
  // Working copy of a saved surface and the version it started from.
  const [editedSurface, setEditedSurface] = useState<VolSurfaceSpec | null>(null);
  const [baselineSurface, setBaselineSurface] = useState<VolSurfaceSpec | null>(null);
  // Shown on the surface list (e.g. why an Optionlet surface cannot be opened).
  const [listNotice, setListNotice] = useState<string | null>(null);
  const [showSurfaceList, setShowSurfaceList] = useState(true);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const surfaces = getVolSurfaces();
    setVolSurfaces(surfaces);
    if (surfaces.length > 0) {
      setVolId(surfaces[0].id);
    }
  }, []);

  useEffect(() => {
    if (!showSurfaceList) {
      // Pick up surface edits/imports without full page reload.
      setVolSurfaces(getVolSurfaces());
    }
  }, [showSurfaceList]);

  const filteredVolSurfaces = useMemo(
    () => volSurfaces.filter(v => surfaceMatchesType(v, surfaceType)),
    [volSurfaces, surfaceType]
  );
  const storedSurface = useMemo(() => volSurfaces.find(v => v.id === volId) ?? null, [volSurfaces, volId]);
  const selectedSurface = useMemo(
    () => draftSurface ?? (editedSurface && editedSurface.id === volId ? editedSurface : storedSurface),
    [draftSurface, editedSurface, storedSurface, volId],
  );
  const updateSelectedSurface = (updater: (surface: VolSurfaceSpec) => VolSurfaceSpec) => {
    if (draftSurface) {
      // Unsaved draft: edits stay purely local. Nothing hits the backend
      // until the first explicit Save (or Calibrate) names the surface.
      setDraftSurface(d => (d ? updater({ ...d, updatedAt: new Date().toISOString() }) : d));
      setDraftTouched(true);
      return;
    }
    if (!selectedSurface) return;
    // Saved surface: edit the working copy; Save writes it.
    if (!baselineSurface || baselineSurface.id !== selectedSurface.id) setBaselineSurface(selectedSurface);
    setEditedSurface(updater({ ...selectedSurface }));
  };

  const comparableSurface = (s: VolSurfaceSpec | null) => {
    if (!s) return '';
    const { updatedAt: _u, createdAt: _c, ...rest } = s as VolSurfaceSpec & { createdAt?: string };
    void _u;
    void _c;
    return stableStringify(rest);
  };
  /** Unsaved edits on a saved surface. */
  const surfaceDirty =
    !draftSurface &&
    editedSurface !== null &&
    editedSurface.id === volId &&
    comparableSurface(editedSurface) !== comparableSurface(baselineSurface ?? storedSurface);

  /** Write the working copy of the saved surface. */
  const saveSelectedSurface = async (): Promise<boolean> => {
    if (!editedSurface) return true;
    try {
      const saved = await saveVolSurface({ ...editedSurface, updatedAt: new Date().toISOString() });
      setVolSurfaces(getVolSurfaces());
      setEditedSurface(null);
      setBaselineSurface(saved);
      setError(null);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save surface');
      return false;
    }
  };

  /** Drop the unsaved edits of the saved surface. */
  const revertSelectedSurface = () => {
    setEditedSurface(baselineSurface && baselineSurface.id === volId && baselineSurface !== storedSurface ? baselineSurface : null);
  };

  // Switching to another surface drops the working copy of the previous one.
  useEffect(() => {
    if (editedSurface && editedSurface.id !== volId) setEditedSurface(null);
    if (baselineSurface && baselineSurface.id !== volId) setBaselineSurface(null);
  }, [volId, editedSurface, baselineSurface]);

  useEffect(() => {
    // While an unsaved draft is active it IS the working surface; do not
    // yank volId onto the first stored surface underneath it.
    if (draftSurface) return;
    if (filteredVolSurfaces.length === 0) return;
    if (!filteredVolSurfaces.some(v => v.id === volId)) {
      setVolId(filteredVolSurfaces[0].id);
    }
  }, [filteredVolSurfaces, volId, draftSurface]);

  // Apply a Swaption kind change to the surface: update `base.shape`, seed
  // surface axes if missing, and seed any SABR matrices that don't yet exist
  // so the editor renders cells without forcing the user to also resize. We
  // intentionally do NOT overwrite existing data, so flipping between kinds
  // and back keeps user edits intact. updatedAt is bumped via the shared
  // `updateSelectedSurface` so dirty-state tracking picks the change up.
  const applyKindChangeToSurface = (kind: SwaptionSurfaceKind) => {
    if (!selectedSurface) return;
    updateSelectedSurface((s) => {
      const next: VolSurfaceSpec = { ...s, base: { ...s.base, shape: shapeForKind(kind) } };
      // Both SabrParams and SabrCalibrate are lognormal-only in v1 — the
      // engine rejects the Normal vol type.
      // Coerce automatically on transition INTO SABR from a Normal surface
      // so users can't accidentally save an invalid state from the editor.
      // We touch only the Normal case; ShiftedLognormal is left alone.
      if ((kind === 'SabrParams' || kind === 'SabrCalibrate') && next.base.volatility_type === 'Normal') {
        next.base = { ...next.base, volatility_type: 'Lognormal' };
      }
      // SmileCube also needs axes — the wire payload masks SmileCube3D as
      // AtmMatrix2D and ships `surface.grid` indexed by axes_expiries ×
      // axes_tenors (see volSurfacePayload.ts). Without seeded axes the
      // Matrix2DEditor would render an empty grid for legacy SmileCube
      // surfaces that only carry `expiries/tenors: number[]`.
      const needsAxes = kind === 'AtmMatrix' || kind === 'SabrParams' || kind === 'SmileCube' || kind === 'SabrCalibrate';
      if (needsAxes) {
        // Legacy `expiries: number[]` is years and may be fractional (e.g.
        // 1/12 for 1 month). yearsToPeriod emits the smallest integer-`n`
        // Period that represents the value exactly, matching the
        // quantra_Period.n:int OpenAPI contract.
        if (!next.axes_expiries || next.axes_expiries.length === 0) {
          next.axes_expiries = next.expiries && next.expiries.length > 0
            ? next.expiries.map(yearsToPeriod)
            : STANDARD_EXPIRIES.slice();
        }
        if (!next.axes_tenors || next.axes_tenors.length === 0) {
          next.axes_tenors = next.tenors && next.tenors.length > 0
            ? next.tenors.map(yearsToPeriod)
            : (kind === 'SabrParams' || kind === 'SabrCalibrate' ? SABR_DEFAULT_TENORS : STANDARD_TENORS).slice();
        }
      }
      if (kind === 'SmileCube') {
        return seedSmileCubeSurface(next) ?? next;
      }
      if (kind === 'SabrParams') {
        const nE = next.axes_expiries?.length || 0;
        const nT = next.axes_tenors?.length || 0;
        for (const pname of SABR_PARAM_NAMES) {
          const field = SABR_PARAM_FIELDS[pname];
          const current = next[field] as MatrixCell[][] | undefined;
          if (!current || current.length === 0) {
            next[field] = seedMatrix(undefined, nE, nT, SABR_PARAM_DEFAULTS[pname]) as never;
          }
        }
      }
      if (kind === 'SabrCalibrate') {
        // Seed a default strike axis if missing. The default of ±100bp / ±50bp
        // / ATM matches typical broker swaption-cube quoting conventions and
        // is what the backend test fixtures use.
        if (!next.axes_strikes || next.axes_strikes.length === 0) {
          next.axes_strikes = DEFAULT_SABR_CALIBRATE_STRIKES.slice();
        }
        // Seed an empty market-vols cube sized (nE × nT × nS) of NaN literals.
        // The Matrix2DEditor renders NaN as an empty input the user fills in.
        const nE = next.axes_expiries?.length || 0;
        const nT = next.axes_tenors?.length || 0;
        const nS = next.axes_strikes.length;
        const existing = next.sabr_market_vols;
        if (!existing || existing.length === 0) {
          const cube: MatrixCell[][][] = [];
          for (let i = 0; i < nE; i += 1) {
            const eRow: MatrixCell[][] = [];
            for (let j = 0; j < nT; j += 1) {
              const tRow: MatrixCell[] = [];
              for (let k = 0; k < nS; k += 1) tRow.push(NaN as MatrixCell);
              eRow.push(tRow);
            }
            cube.push(eRow);
          }
          next.sabr_market_vols = cube;
        }
        // Seed a sensible default options block: beta_fixed=true / beta=0.5 is
        // the textbook anchoring choice for swaption SABR (lets the
        // calibrator move only α/ρ/ν, which is well-posed for sparse data).
        if (!next.sabr_calibration_options) {
          next.sabr_calibration_options = { beta_fixed: true, beta_value: 0.5, vega_weighted_smile_fit: false };
        }
      }
      return next;
    });
  };

  /**
   * Make `surface` the working surface. Returns the inferred surface type, or
   * null when the surface cannot be opened here (the reason goes on the list).
   * The caller resets the sampler around it.
   */
  const openSurface = (surface: VolSurfaceSpec): SurfaceType | null => {
    if ((surface as any).payload_type === 'OptionletVolSpec') {
      setListNotice(`"${surface.id}": ${unsupportedSurfaceReason(surface)} You can export or delete it from this list.`);
      return null;
    }
    setListNotice(null);
    setDraftSurface(null);
    setDraftName('');
    setEditedSurface(null);
    setBaselineSurface(surface);
    setVolId(surface.id);
    const inferredType = inferSurfaceTypeFromSurface(surface);
    setSurfaceType(inferredType);
    if (inferredType === 'Swaption') {
      const inferredKind = inferSwaptionKindFromSurface(surface);
      setSwaptionKind(inferredKind);
      // Backfill `axes_expiries`/`axes_tenors` from the legacy
      // `expiries`/`tenors: number[]` (years) for editable kinds whose
      // saved surface predates the period-axes field. Without this the
      // Matrix2DEditor mounted by Step 1.5 renders its empty-state for
      // legacy surfaces like `swaptvol_dense`. Pure helper lives in
      // helpers.ts; tested in helpers.test.ts.
      if (inferredKind !== 'Constant') {
        let seeded = backfillSurfaceAxesFromLegacy(surface, inferredKind as EditableSwaptionKind);
        // Smile cubes saved before the cube editor carry only an ATM grid:
        // give them their strike axis + cube (ATM column from the grid).
        if (inferredKind === 'SmileCube') seeded = seedSmileCubeSurface(seeded ?? surface) ?? seeded;
        // Opening never writes: the filled-in axes are part of the working
        // copy (and of its baseline), saved with the user's next Save.
        if (seeded) {
          setEditedSurface(seeded);
          setBaselineSurface(seeded);
        }
      }
    }
    setShowSurfaceList(false);
    return inferredType;
  };

  /** Delete (the page asks first and offers Restore); throws on failure. */
  const handleDeleteSurface = async (surface: VolSurfaceSpec) => {
    await deleteVolSurface(surface.id);
    const next = getVolSurfaces();
    setVolSurfaces(next);
    if (volId === surface.id) {
      setVolId(next[0]?.id || '');
    }
  };

  /** Copy a surface under `name` (the page picks a free one); throws on failure. */
  const handleDuplicateSurface = async (surface: VolSurfaceSpec, name: string) => {
    const now = new Date().toISOString();
    await saveVolSurface({
      ...JSON.parse(JSON.stringify(surface)),
      id: name,
      createdAt: now,
      updatedAt: now,
    } as VolSurfaceSpec);
    setVolSurfaces(getVolSurfaces());
  };

  const handleExportAllSurfaces = () => {
    if (volSurfaces.length === 0) return;
    exportVolSurfaces(volSurfaces);
  };

  const handleImportSurfaces = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      await importVolSurfaces(file);
      setVolSurfaces(getVolSurfaces());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import surfaces');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  /**
   * Start an unsaved draft of `targetType`. Draft-first: nothing is persisted
   * here. The draft exists only in component state until the user names it
   * and clicks "Save surface" (or calibrates, which saves first). The caller
   * resets the sampler around it.
   */
  const startDraft = (targetType: SurfaceType) => {
    setDraftSurface(createDraftSurfaceSpec(targetType, asOfDate));
    setDraftTouched(false);
    setDraftName('');
    setVolId('');
    setSurfaceType(targetType);
    setSwaptionKind('Constant');
    setShowSurfaceList(false);
  };

  /** Drop the active draft (drafts are marked unsaved). */
  const discardDraft = () => {
    setDraftSurface(null);
    setDraftName('');
  };

  /**
   * Persist the active draft under the user-entered name. Returns the saved
   * spec, or null (with the error surfaced) when the name is missing/taken
   * or the backend write fails.
   */
  const handleSaveDraft = async (): Promise<VolSurfaceSpec | null> => {
    if (!draftSurface) return null;
    const nameError = validateNewSurfaceName(draftName, volSurfaces.map(s => s.id));
    if (nameError) {
      setError(nameError);
      return null;
    }
    const saved: VolSurfaceSpec = {
      ...draftSurface,
      id: draftName.trim(),
      updatedAt: new Date().toISOString(),
    };
    try {
      await saveVolSurface(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save surface');
      return null;
    }
    setVolSurfaces(getVolSurfaces());
    setVolId(saved.id);
    setDraftSurface(null);
    setDraftName('');
    setError(null);
    return saved;
  };

  /**
   * Calibration needs a stored surface (the response caches onto its row).
   * For a saved surface this is a pass-through; for a draft it saves first
   * under the entered name and throws a clear message when no name is set.
   */
  const ensureSurfaceSaved = async (): Promise<VolSurfaceSpec> => {
    if (!draftSurface) {
      if (!selectedSurface) throw new Error('No surface selected.');
      return selectedSurface;
    }
    const nameError = validateNewSurfaceName(draftName, volSurfaces.map(s => s.id));
    if (nameError) {
      throw new Error(`Calibrating saves the surface first. ${nameError}`);
    }
    const saved = await handleSaveDraft();
    if (!saved) throw new Error('Failed to save the surface before calibrating.');
    return saved;
  };

  /**
   * Persist calibration diagnostics onto a SAVED surface row by id, reading
   * the store fresh at call time. Used by the SabrCalibrate editor instead of
   * the generic updateSelectedSurface because the calibrate flow may have
   * JUST promoted a draft to a saved surface inside the same async handler
   * (a stale updateSelectedSurface closure would still see the draft).
   */
  const persistCalibrationCache = (
    surfaceId: string,
    cacheData: NonNullable<VolSurfaceSpec['sabr_last_calibration']>,
  ) => {
    const current = getVolSurfaces().find(s => s.id === surfaceId);
    if (!current) return;
    const updated: VolSurfaceSpec = {
      ...current,
      sabr_last_calibration: cacheData,
      updatedAt: new Date().toISOString(),
    };
    setVolSurfaces(prev => prev.map(s => (s.id === surfaceId ? updated : s)));
    // Keep the working copy (and its baseline) in step with the stored row.
    setEditedSurface(e => (e && e.id === surfaceId ? { ...e, sabr_last_calibration: cacheData } : e));
    setBaselineSurface(b => (b && b.id === surfaceId ? { ...b, sabr_last_calibration: cacheData } : b));
    void saveVolSurface(updated)
      .then(() => setVolSurfaces(getVolSurfaces()))
      .catch(err => setError(err instanceof Error ? err.message : 'Failed to save surface'));
  };

  /** Store the SabrParams surface made from a calibration and switch to it. */
  const saveCalibratedSurface = (calibrated: VolSurfaceSpec) => {
    void saveVolSurface(calibrated)
      .then(() => {
        setVolSurfaces(getVolSurfaces());
        setVolId(calibrated.id);
        setSwaptionKind('SabrParams');
      })
      .catch(err => setError(err instanceof Error ? err.message : 'Failed to save calibrated surface'));
  };

  return {
    volSurfaces,
    setVolSurfaces,
    draftSurface,
    draftName,
    setDraftName,
    draftTouched,
    surfaceType,
    setSurfaceType,
    swaptionKind,
    setSwaptionKind,
    volId,
    setVolId,
    surfaceDirty,
    saveSelectedSurface,
    revertSelectedSurface,
    listNotice,
    showSurfaceList,
    setShowSurfaceList,
    fileInputRef,
    filteredVolSurfaces,
    selectedSurface,
    updateSelectedSurface,
    applyKindChangeToSurface,
    openSurface,
    startDraft,
    discardDraft,
    handleDeleteSurface,
    handleDuplicateSurface,
    handleExportAllSurfaces,
    handleImportSurfaces,
    handleSaveDraft,
    ensureSurfaceSaved,
    persistCalibrationCache,
    saveCalibratedSurface,
  };
}

export type VolSurfaceSelection = ReturnType<typeof useVolSurfaceSelection>;
