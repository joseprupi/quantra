import type { SwaptionVolDiagnostics } from '../../../../lib/quantra-types';
import type { TimeUnit } from '../../../../lib/types';
import { buildSabrFittedCsv, buildSabrParamsCsv, csvNameSlug, decodeDiagnosticsPeriod } from '../helpers';
import { downloadFile } from '../download';
import { periodLabel } from '../format';
import type { Period } from '../types';
import SabrFittedSmiles from './SabrFittedSmiles';
import { CalibratedMatrixView, SabrPerNodeResultsTable } from './SabrDiagnosticsTables';
import type { SabrFittedSmilesState } from './useSabrFittedSmiles';

const downloadCsv = (filename: string, content: string) => downloadFile(content, 'text/csv', filename);

/**
 * SABR calibration diagnostics: overall fit, warnings, the per-node results
 * table, CSV downloads, the fitted smiles and the per-node parameter grids.
 */
export default function SabrCalibrationResults({
  diagnostics,
  surface,
  nE,
  nT,
  expiries,
  tenors,
  fittedSmiles,
  fittedSource,
  fittedLoading,
  fittedNote,
  fittedFallbackReason,
}: SabrFittedSmilesState & {
  diagnostics: SwaptionVolDiagnostics;
  surface: { id: string };
  /** Surface axes, used when the diagnostics carry no dimensions of their own. */
  nE: number;
  nT: number;
  expiries: Period[];
  tenors: Period[];
}) {
  // ---------- Diagnostics UI helpers ----------
  const cal = diagnostics?.calibration;
  // Backend warns at per-node RMSE in (50bp, 100bp) and QL throws above 100bp;
  // mirror that band in the UI. Anything above 50bp is yellow; the backend
  // warnings array fires above 50bp too.
  const RMSE_WARN_BP = 50;
  const RMSE_ERROR_BP = 100;
  const overallRmseBp = (cal?.overall_rmse ?? NaN) * 10000;
  const overallTone = !Number.isFinite(overallRmseBp)
    ? 'neutral'
    : overallRmseBp > RMSE_ERROR_BP
      ? 'error'
      : overallRmseBp > RMSE_WARN_BP
        ? 'warn'
        : 'ok';
  const reshapeForTable = (flat?: number[]): number[][] => {
    const calNE = diagnostics?.n_expiries ?? nE;
    const calNT = diagnostics?.n_tenors ?? nT;
    const out: number[][] = [];
    for (let i = 0; i < calNE; i += 1) {
      const row: number[] = [];
      for (let j = 0; j < calNT; j += 1) row.push(flat?.[i * calNT + j] ?? NaN);
      out.push(row);
    }
    return out;
  };
  // diagnostics.expiries/tenors come back with the NUMERIC FlatBuffers
  // TimeUnit enum (e.g. {n: 1, unit: 8} = 1 Year) — decode to the string
  // unit before labelling, else every node would label as Days.
  const toLocalPeriod = (p: { n: number; unit: number | string }): Period => {
    const d = decodeDiagnosticsPeriod(p);
    return { n: d.n, unit: d.unit as TimeUnit };
  };
  const calRowLabels = (diagnostics?.expiries
    ? diagnostics.expiries.map(toLocalPeriod)
    : expiries).map(periodLabel);
  const calColLabels = (diagnostics?.tenors
    ? diagnostics.tenors.map(toLocalPeriod)
    : tenors).map(periodLabel);

  return (
    <div className="border border-line-strong rounded-lg p-3 space-y-3 bg-surface-raised">
      <div className="flex items-baseline justify-between flex-wrap gap-2">
        <h3 className="text-xs font-semibold text-fg">Calibration diagnostics</h3>
        <div className="flex items-center gap-3 text-[11px]">
          <span className="text-fg-muted">
            Overall RMSE:{' '}
            <span className={`font-mono font-medium ${overallTone === 'error' ? 'text-error' : overallTone === 'warn' ? 'text-warn' : 'text-fg'}`}>
              {Number.isFinite(overallRmseBp) ? `${overallRmseBp.toFixed(2)} bp` : '—'}
            </span>
          </span>
          {cal?.converged !== undefined && (
            <span className={`px-1.5 py-0.5 rounded ${cal.converged ? 'bg-ok-tint text-ok border border-ok-line' : 'bg-warn-tint text-warn border border-warn-line'}`}>
              {cal.converged ? 'converged' : 'not converged'}
            </span>
          )}
        </div>
      </div>
      {overallTone === 'warn' && (
        <div className="p-2 text-xs bg-warn-tint border border-warn-line rounded text-warn">
          ⚠ Overall RMSE is between {RMSE_WARN_BP}bp and {RMSE_ERROR_BP}bp — fit quality is degraded. Inspect per-node RMSE to find the offending nodes; consider adjusting β anchoring or the strike grid.
        </div>
      )}
      {overallTone === 'error' && (
        <div className="p-2 text-xs bg-error-tint border border-error-line rounded text-error">
          ✕ Overall RMSE exceeds {RMSE_ERROR_BP}bp — calibration is unreliable. The QuantLib calibrator's internal tolerance is 1%; values near or above that band typically indicate inconsistent market quotes.
        </div>
      )}
      {(diagnostics.warnings || []).length > 0 && (
        <div className="p-2 text-xs bg-warn-tint border border-warn-line rounded text-warn space-y-0.5">
          {(diagnostics.warnings || []).map((w, i) => (
            <div key={`warn-${i}`}>⚠ {w}</div>
          ))}
        </div>
      )}
      <SabrPerNodeResultsTable
        diagnostics={diagnostics}
        expiryLabels={calRowLabels}
        tenorLabels={calColLabels}
      />
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => downloadCsv(
            `sabr-${csvNameSlug(surface.id)}-params.csv`,
            buildSabrParamsCsv(diagnostics, calRowLabels, calColLabels),
          )}
          className="px-3 py-1.5 text-xs font-medium border border-line-strong rounded hover:bg-surface-sunken"
          title="One row per (expiry, tenor) node: forward, ATM vol, time to expiry, calibrated alpha/beta/rho/nu, per-node RMSE."
        >
          Download parameters CSV
        </button>
        <button
          type="button"
          disabled={!fittedSmiles || fittedSmiles.length === 0}
          onClick={() => {
            if (!fittedSmiles) return;
            downloadCsv(
              `sabr-${csvNameSlug(surface.id)}-fitted-surface.csv`,
              buildSabrFittedCsv(fittedSmiles),
            );
          }}
          className="px-3 py-1.5 text-xs font-medium border border-line-strong rounded hover:bg-surface-sunken disabled:opacity-50"
          title="Long format, one row per (expiry, tenor, strike_spread_bp): the dense fitted-vol grid behind the smile plot."
        >
          Download fitted surface CSV
        </button>
      </div>
      {fittedSmiles && fittedSmiles.length > 0 && (
        <SabrFittedSmiles
          nodes={fittedSmiles}
          source={fittedSource}
          loading={fittedLoading}
          note={fittedNote}
          fallbackReason={fittedFallbackReason}
        />
      )}
      {!fittedSmiles && fittedNote && (
        <div className="p-2 text-[11px] bg-warn-tint border border-warn-line rounded text-warn">{fittedNote}</div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <CalibratedMatrixView
          title="α (alpha) per node"
          rows={calRowLabels}
          cols={calColLabels}
          values={reshapeForTable(diagnostics.alpha_per_node)}
          precision={6}
        />
        <CalibratedMatrixView
          title="β (beta) per node"
          rows={calRowLabels}
          cols={calColLabels}
          values={reshapeForTable(diagnostics.beta_per_node)}
          precision={4}
        />
        <CalibratedMatrixView
          title="ρ (rho) per node"
          rows={calRowLabels}
          cols={calColLabels}
          values={reshapeForTable(diagnostics.rho_per_node)}
          precision={4}
          colorMode="diverging"
        />
        <CalibratedMatrixView
          title="ν (nu) per node"
          rows={calRowLabels}
          cols={calColLabels}
          values={reshapeForTable(diagnostics.nu_per_node)}
          precision={4}
        />
      </div>
      <CalibratedMatrixView
        title="Per-node fit error (RMSE, bp)"
        rows={calRowLabels}
        cols={calColLabels}
        values={reshapeForTable(cal?.per_node_rmse).map((row) => row.map((v) => v * 10000))}
        precision={2}
      />
    </div>
  );
}
