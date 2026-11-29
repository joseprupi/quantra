import { useEffect, useMemo, useState } from 'react';
import { orchestratorPost } from '../../../../lib/api/orchestrator';
import { describeVolToolError } from '../../../../lib/api/volToolErrors';
import type { CalibrateSwaptionVolResponse, SwaptionVolDiagnostics } from '../../../../lib/quantra-types';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import type { SwapIndexConventions } from '../../../../lib/swapIndexConventions';
import type { Curve, CurveSet } from '../../../../lib/types';
import Matrix2DEditor, { type MatrixCell } from '../../../../components/ui/Matrix2DEditor';
import { cubeToNodesMatrix, nodesMatrixToCube } from '../helpers';
import { normalizeStrikeGrid, periodLabel } from '../format';
import StrikeGridEditor from '../inputs/StrikeGridEditor';
import SabrCalibrationResults from './SabrCalibrationResults';
import SurfaceAxesEditor from './SurfaceAxesEditor';
import {
  buildSabrPricingBlock,
  calibrationCacheFromDiagnostics,
  composeCalibrateError,
  diagnosticsFromCache,
  sabrParamsSurfaceFromDiagnostics,
} from './sabrCalibration';
import { useSabrFittedSmiles } from './useSabrFittedSmiles';

/**
 * SABR-calibrate editor block: market-vol cube editor + calibration options
 * panel + "Calibrate now" / "Save as SabrParams" actions.
 *
 * Layout mirrors `SabrParamsEditorBlock`:
 *   - SurfaceAxesEditor (shared) for axes_expiries / axes_tenors.
 *   - StrikeAxisEditor (thin wrapper around the existing StrikeGridEditor)
 *     for surface.axes_strikes — strike spreads from per-node ATM forward
 *     (rate units, e.g. -0.02 = -200bp), matching the backend
 *     SwaptionSabrCalibrateSpec strike-axis interpretation.
 *   - Tabbed Matrix2DEditor where each tab is a strike level; rows × cols =
 *     expiries × tenors. Reuses the same component as SabrParams; cells
 *     accept literal numbers or quote references with the same per-cell
 *     validation pattern (must be > 0, finite).
 *   - Calibration options: beta_fixed checkbox, beta_value numeric (only
 *     editable when fixed), vega_weighted_smile_fit toggle. NO weights[]
 *     vector — the engine rejects non-empty weights.
 *   - Calibrate-now button + diagnostics display + Save-as-SabrParams.
 */
export default function SabrCalibratePanel({
  surface,
  onChange,
  quoteIdOptions,
  swapIndexId,
  swapIndexConventions,
  discountingCurveId,
  forwardingCurveId,
  curveSet,
  resolvedCurves,
  floatIndexId,
  asOfDate,
  sampleErrorHint,
  ensureSurfaceSaved,
  persistCalibrationCache,
  onCalibrationSaved,
}: {
  surface: VolSurfaceSpec;
  onChange: (updater: (s: VolSurfaceSpec) => VolSurfaceSpec) => void;
  quoteIdOptions: string[];
  swapIndexId: string;
  /** The swap index conventions the workbench uses (shared with the sampler). */
  swapIndexConventions: SwapIndexConventions;
  discountingCurveId: string;
  forwardingCurveId: string;
  curveSet: CurveSet | null;
  resolvedCurves: Curve[];
  floatIndexId: string;
  asOfDate: string;
  sampleErrorHint: string | null;
  /** Returns the surface to calibrate, saving an unsaved draft first (throws
   * with an actionable message when the draft has no name yet). */
  ensureSurfaceSaved: () => Promise<VolSurfaceSpec>;
  /** Persists the diagnostics cache onto the SAVED surface row by id (safe
   * against the draft-promotion race; see the parent implementation). */
  persistCalibrationCache: (
    surfaceId: string,
    cacheData: NonNullable<VolSurfaceSpec['sabr_last_calibration']>,
  ) => void;
  onCalibrationSaved: (newSurface: VolSurfaceSpec) => void;
}) {
  const expiries = surface.axes_expiries || [];
  const tenors = surface.axes_tenors || [];
  const strikes = surface.axes_strikes || [];
  const nE = expiries.length;
  const nT = tenors.length;
  const nS = strikes.length;
  const opts = surface.sabr_calibration_options || {};
  const cube = (surface.sabr_market_vols || []) as MatrixCell[][][];
  const [newStrike, setNewStrike] = useState(0);
  const [calibrating, setCalibrating] = useState(false);
  const [calibrateError, setCalibrateError] = useState<string | null>(null);
  const pricingInputs = { asOfDate, resolvedCurves, curveSet, swapIndexId, floatIndexId, swapIndexConventions };
  const fitted = useSabrFittedSmiles({ ...pricingInputs, discountingCurveId, forwardingCurveId });
  const { loadFittedSmiles, resetFittedSmiles } = fitted;
  // Local mirror of the cached diagnostics so the just-completed calibrate
  // result renders immediately without needing the parent to round-trip a
  // new VolSurfaceSpec read.
  const [diagnostics, setDiagnostics] = useState<SwaptionVolDiagnostics | null>(() => diagnosticsFromCache(surface));
  // Reset the local diagnostics view when the user opens a different surface
  // so we don't show stale α/ρ/ν grids from the previous SABR-calibrate
  // surface mid-edit.
  useEffect(() => {
    const diag = diagnosticsFromCache(surface);
    if (!diag) {
      setDiagnostics(null);
      resetFittedSmiles();
      return;
    }
    setDiagnostics(diag);
    // Re-render the fitted smiles for a cached calibration too (keyed so a
    // fresh calibrate that just promoted a draft does not double-load).
    void loadFittedSmiles(diag, surface, `${surface.id}|${surface.sabr_last_calibration?.cached_at}`);
  }, [surface.id]);

  // The vols editor renders the cube as ONE flat table: rows = (expiry,
  // tenor) calibration nodes in row-major order, cols = strike spreads. A
  // whole broker-style smile table therefore pastes in a single go.
  const writeNodesMatrix = (next: MatrixCell[][]) => {
    onChange((s) => ({ ...s, sabr_market_vols: nodesMatrixToCube(next, nE, nT, nS) }));
  };

  const writeStrikeAxis = (next: number[]) => {
    const sorted = normalizeStrikeGrid(next);
    onChange((s) => {
      const oldStrikes = s.axes_strikes || [];
      const old = (s.sabr_market_vols || []) as MatrixCell[][][];
      // Map old strike index to new strike index by exact-value match (after
      // normalize). Cells whose strike is dropped are forgotten; new strikes
      // get NaN literals. This way deleting/adding a strike doesn't corrupt
      // the rest of the cube.
      const strikeIdxLookup = sorted.map((s2) =>
        oldStrikes.findIndex((o) => Math.abs(o - s2) < 1e-12)
      );
      const newCube: MatrixCell[][][] = [];
      for (let i = 0; i < nE; i += 1) {
        const eRow: MatrixCell[][] = [];
        for (let j = 0; j < nT; j += 1) {
          const tRow: MatrixCell[] = [];
          for (let k = 0; k < sorted.length; k += 1) {
            const oldK = strikeIdxLookup[k];
            tRow.push(oldK >= 0 ? (old?.[i]?.[j]?.[oldK] ?? (NaN as MatrixCell)) : (NaN as MatrixCell));
          }
          eRow.push(tRow);
        }
        newCube.push(eRow);
      }
      return { ...s, axes_strikes: sorted, sabr_market_vols: newCube };
    });
  };

  const updateOptions = (patch: Partial<NonNullable<VolSurfaceSpec['sabr_calibration_options']>>) => {
    onChange((s) => ({
      ...s,
      sabr_calibration_options: {
        ...(s.sabr_calibration_options || {}),
        ...patch,
      },
    }));
  };

  // Project the cube onto the flat nodes-by-strikes matrix for the editor.
  // `null` cells (NaN literals that went through a JSON save/reload round
  // trip) are coerced back to NaN so they render as empty inputs.
  const nodesMatrix: MatrixCell[][] = useMemo(
    () => cubeToNodesMatrix(cube, nE, nT, nS),
    [cube, nE, nT, nS],
  );
  const nodeRowLabels = useMemo(() => {
    const out: string[] = [];
    for (let i = 0; i < nE; i += 1) {
      for (let j = 0; j < nT; j += 1) {
        out.push(`${periodLabel(expiries[i])} x ${periodLabel(tenors[j])}`);
      }
    }
    return out;
  }, [expiries, tenors, nE, nT]);

  const validateMarketVolCell = (cell: MatrixCell) => {
    if (cell && typeof cell === 'object' && 'quoteId' in cell) {
      return cell.quoteId.trim().length === 0 ? 'quote id required' : null;
    }
    if (typeof cell !== 'number') return null;
    if (!Number.isFinite(cell)) return 'must be a finite number';
    if (!(cell > 0)) return 'σ must be > 0';
    return null;
  };

  const formatStrikeTab = (s: number) => {
    const bp = s * 10000;
    if (Math.abs(bp) < 0.5) return 'ATM';
    return `${bp >= 0 ? '+' : ''}${bp.toFixed(0)} bp`;
  };

  // ---------- Calibrate-now ----------
  const handleCalibrateNow = async () => {
    setCalibrateError(null);
    setCalibrating(true);
    try {
      // Pre-flight UI guards mirror the wire helper's parse-time rejections
      // so we surface a clear message before kicking off a spinner.
      if (!swapIndexId) throw new Error('Pick a Swap Index ID first.');
      if (!discountingCurveId) throw new Error('Pick a Discounting Curve first.');
      if (!forwardingCurveId) throw new Error('Pick a Forwarding Curve first.');
      if (!curveSet) throw new Error('Pick a Curve Set first.');
      // Calibration caches its diagnostics onto the surface row, so an
      // unsaved draft is persisted first (this throws a clear message when
      // the draft has no name yet).
      const subject = await ensureSurfaceSaved();
      const { pricing } = await buildSabrPricingBlock(subject, pricingInputs);
      const request = {
        pricing,
        vol_id: subject.id,
        discounting_curve_id: discountingCurveId,
        forwarding_curve_id: forwardingCurveId,
      };
      const resp = await orchestratorPost<CalibrateSwaptionVolResponse>('/v1/calibrate-swaption-vol', request);
      if (!resp.ok || !resp.data) {
        throw new Error(resp.ok ? 'Calibration failed' : describeVolToolError(resp.envelope, [subject]));
      }
      const diag = resp.data.diagnostics;
      setDiagnostics(diag);
      // Cache the diagnostics on the surface so reopening it later shows the
      // last calibration without firing the endpoint.
      // Persisted by id via the parent (NOT the generic onChange updater):
      // the surface may have JUST been promoted from a draft inside this
      // handler, and a stale onChange closure would still target the draft.
      const cachedAt = new Date().toISOString();
      persistCalibrationCache(subject.id, calibrationCacheFromDiagnostics(diag, nE, nT, cachedAt));
      void loadFittedSmiles(diag, subject, `${subject.id}|${cachedAt}`);
    } catch (e) {
      setCalibrateError(composeCalibrateError(e instanceof Error ? e.message : 'Calibration failed', sampleErrorHint));
    } finally {
      setCalibrating(false);
    }
  };

  // ---------- Save calibrated parameters as new SabrParams surface ----------
  const handleSaveAsParams = () => {
    if (!diagnostics) return;
    onCalibrationSaved(sabrParamsSurfaceFromDiagnostics(surface, diagnostics, { nE, nT, expiries, tenors }));
  };

  return (
    <div className="border border-line rounded-lg p-3 space-y-3 bg-surface">
      <SurfaceAxesEditor
        surface={surface}
        onChange={onChange}
        title="Surface axes — define the SABR calibration grid dimensions"
        helperText="Calibration runs one SABR fit per (expiry, tenor) node. Strikes axis below holds the spreads from per-node ATM forward (rate units, e.g. -0.005 = -50bp)."
      />
      <div className="border border-line-strong rounded-lg p-3 space-y-2 bg-surface-raised">
        <h3 className="text-xs font-semibold text-fg">Strike axis (spreads from ATM forward, in basis points)</h3>
        <p className="text-[11px] text-fg-disabled">
          The same spread vector applies at every (expiry, tenor) node. ATM = 0; a conventional broker grid is -200, -100, 0, 100, 200.
        </p>
        <StrikeGridEditor
          strikes={strikes}
          setStrikes={writeStrikeAxis}
          newStrike={newStrike}
          setNewStrike={setNewStrike}
          displayUnit="bp"
        />
      </div>
      {nS > 0 && (
        <div>
          <div className="flex items-baseline justify-between mt-2 mb-2">
            <h3 className="text-xs font-semibold text-fg">Market vols (lognormal σ)</h3>
            <span className="text-[11px] text-fg-muted">rows = expiry x tenor nodes, cols = strike spreads</span>
          </div>
          <Matrix2DEditor
            value={nodesMatrix}
            onChange={writeNodesMatrix}
            rowLabels={nodeRowLabels}
            colLabels={strikes.map(formatStrikeTab)}
            rowAxisLabel="Node"
            colAxisLabel="Strike"
            quoteIdOptions={quoteIdOptions}
            validateCell={validateMarketVolCell}
            ariaLabel="SABR market vol cube editor (rows are expiry x tenor nodes, cols are strike spreads)"
          />
          <p className="text-[11px] text-fg-disabled mt-2">
            Every cell must be a positive lognormal σ (or a quote reference resolving to one). Paste a whole nodes-by-strikes table straight from a spreadsheet.
          </p>
        </div>
      )}
      <div className="border border-line-strong rounded-lg p-3 space-y-2 bg-surface-raised">
        <h3 className="text-xs font-semibold text-fg">Calibration options</h3>
        <div className="grid grid-cols-3 gap-3 items-end">
          <label className="flex items-center gap-2 text-xs text-fg-secondary select-none">
            <input
              type="checkbox"
              checked={opts.beta_fixed === true}
              onChange={(e) => updateOptions({ beta_fixed: e.target.checked })}
            />
            Fix β
          </label>
          <div>
            <label className="block text-[11px] font-medium text-fg-secondary mb-1">β value (when fixed)</label>
            <input
              type="number"
              step="0.01"
              min="0"
              max="1"
              className="w-full px-2 py-1 bg-surface-raised border border-line-strong rounded text-sm font-mono disabled:bg-surface-sunken disabled:text-fg-disabled"
              value={opts.beta_value ?? 0.5}
              disabled={opts.beta_fixed !== true}
              onChange={(e) => {
                const v = Number(e.target.value);
                updateOptions({ beta_value: Number.isFinite(v) ? v : 0.5 });
              }}
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-fg-secondary select-none">
            <input
              type="checkbox"
              checked={opts.vega_weighted_smile_fit === true}
              onChange={(e) => updateOptions({ vega_weighted_smile_fit: e.target.checked })}
            />
            Vega-weighted smile fit
          </label>
        </div>
        <p className="text-[11px] text-fg-disabled">
          Per-strike weights[] vector is intentionally NOT exposed — the backend rejects non-empty weights (QuantLib 1.41 only exposes vega-weighted fit as a single boolean flag).
        </p>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={handleCalibrateNow}
          disabled={calibrating || nE === 0 || nT === 0 || nS === 0}
          className="px-3 py-1.5 text-xs font-medium bg-accent text-accent-fg rounded hover:bg-accent-hover disabled:opacity-50"
        >
          {calibrating ? 'Calibrating…' : '▶ Calibrate now'}
        </button>
        {diagnostics && (
          <button
            type="button"
            onClick={handleSaveAsParams}
            className="px-3 py-1.5 text-xs font-medium border border-line-strong rounded hover:bg-surface-sunken"
            title="Create a new SabrParams surface with the calibrated α/β/ρ/ν grids. The original SabrCalibrate surface stays unchanged."
          >
            Save calibrated parameters as new SabrParams surface
          </button>
        )}
        {diagnostics && surface.sabr_last_calibration?.cached_at && (
          <span className="text-[11px] text-fg-muted">
            Cached at {new Date(surface.sabr_last_calibration.cached_at).toLocaleTimeString()}
          </span>
        )}
      </div>
      {calibrateError && (
        <div className="space-y-1">
          <div className="p-2 text-xs bg-error-tint border border-error-line rounded text-error whitespace-pre-wrap">{calibrateError}</div>
          {/^(QuantLib error|gRPC error|ABORTED|UNKNOWN)\b/i.test(calibrateError) && (
            <div className="p-2 text-[11px] bg-warn-tint border border-warn-line rounded text-warn">
              <div className="font-semibold mb-1">Common causes for a generic QuantLib error here:</div>
              <ul className="list-disc list-inside space-y-0.5">
                <li>Market σ cube too rough/peaky for SABR to fit within QuantLib&apos;s 15bp RMSE tolerance — try smoothing the smile or reducing per-strike dispersion.</li>
                <li>One or more strikes pushes K = forward + spread below zero (or near zero). For low-rate currencies (EUR), shrink the negative-spread wing or switch the surface to <code>ShiftedLognormal</code>.</li>
                <li>β fixed at an extreme (0 or 1). β = 0.5 is the safest starting point for most rate cubes.</li>
                <li>Calibration node sits at the very end of the curve horizon, leaving QuantLib no extrapolation room. Trim the longest expiry/tenor by 1Y.</li>
                <li>Open the <strong>Sampler</strong> tab — sampling exercises the same SABR fit and prints the failing node + RMSE inline (the calibrate endpoint is unfortunately gRPC-only and loses the verbose text).</li>
              </ul>
            </div>
          )}
        </div>
      )}
      {diagnostics && (
        <SabrCalibrationResults
          diagnostics={diagnostics}
          surface={surface}
          nE={nE}
          nT={nT}
          expiries={expiries}
          tenors={tenors}
          fittedSmiles={fitted.fittedSmiles}
          fittedSource={fitted.fittedSource}
          fittedLoading={fitted.fittedLoading}
          fittedNote={fitted.fittedNote}
          fittedFallbackReason={fitted.fittedFallbackReason}
        />
      )}
    </div>
  );
}
