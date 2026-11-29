import { useState } from 'react';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import Matrix2DEditor, { fillAll, type Matrix2D, type MatrixCell } from '../../../../components/ui/Matrix2DEditor';
import { SABR_PARAM_FIELDS, SABR_PARAM_LABELS, SABR_PARAM_NAMES } from '../constants';
import { periodLabel } from '../format';
import type { SabrParamName } from '../types';
import SurfaceAxesEditor from './SurfaceAxesEditor';

/**
 * SABR-params editor block: shared surface-axes editor + tabbed Matrix2DEditor
 * for the four parameter grids. Each tab carries its own validation closure.
 * The β tab has a "Fill all with 0.5" affordance that delegates to the same
 * `fillAll` helper used by Matrix2DEditor's generic "Fill all…" button — no
 * forked fill logic.
 */
export default function SabrParamsEditorBlock({
  surface,
  onChange,
  quoteIdOptions,
}: {
  surface: VolSurfaceSpec;
  onChange: (updater: (s: VolSurfaceSpec) => VolSurfaceSpec) => void;
  quoteIdOptions: string[];
}) {
  const [activeParam, setActiveParam] = useState<SabrParamName>('alpha');
  const expiries = surface.axes_expiries || [];
  const tenors = surface.axes_tenors || [];
  const nE = expiries.length;
  const nT = tenors.length;
  const rowLabels = expiries.map(periodLabel);
  const colLabels = tenors.map(periodLabel);
  const grid = (surface[SABR_PARAM_FIELDS[activeParam]] as MatrixCell[][] | undefined) || [];

  const writeGrid = (param: SabrParamName, next: MatrixCell[][]) => {
    const field = SABR_PARAM_FIELDS[param];
    onChange((s) => ({ ...s, [field]: next } as VolSurfaceSpec));
  };

  const validateForParam = (param: SabrParamName) => (cell: MatrixCell) => {
    if (cell && typeof cell === 'object' && 'quoteId' in cell) {
      return cell.quoteId.trim().length === 0 ? 'quote id required' : null;
    }
    if (typeof cell !== 'number') return null;
    if (!Number.isFinite(cell)) return 'must be a finite number';
    if (param === 'alpha' && !(cell > 0)) return 'α must be > 0';
    if (param === 'beta' && !(cell >= 0 && cell <= 1)) return 'β must be in [0, 1]';
    if (param === 'rho' && !(cell > -1 && cell < 1)) return 'ρ must be in (−1, 1)';
    if (param === 'nu' && !(cell > 0)) return 'ν must be > 0';
    return null;
  };

  const handleBetaFillHalf = () => {
    // Uses the same fillAll helper as the editor's generic "Fill all…" button
    // (imported from Matrix2DEditor) so the fill semantics stay consistent.
    const next = fillAll(grid as Matrix2D, nE, nT, 0.5 as MatrixCell);
    writeGrid('beta', next);
  };

  return (
    <div className="border border-line rounded-lg p-3 space-y-3 bg-surface">
      <SurfaceAxesEditor
        surface={surface}
        onChange={onChange}
        title="Surface axes — define the SABR matrix dimensions"
        helperText="All four SABR parameter grids (α, β, ρ, ν) share these axes. They are independent of the sampling axes below."
      />
      <div>
        <div className="flex items-center gap-2 border-b border-line">
          {SABR_PARAM_NAMES.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setActiveParam(p)}
              className={
                p === activeParam
                  ? 'px-3 py-1.5 text-xs font-medium border-b-2 border-accent text-fg'
                  : 'px-3 py-1.5 text-xs font-medium border-b-2 border-transparent text-fg-muted hover:text-fg'
              }
              aria-selected={p === activeParam}
              role="tab"
            >
              {SABR_PARAM_LABELS[p]}
            </button>
          ))}
        </div>
        <div className="flex items-baseline justify-between mt-2 mb-2">
          <h3 className="text-xs font-semibold text-fg">
            {SABR_PARAM_LABELS[activeParam]} — per-node literals or quote references
          </h3>
          <span className="text-[11px] text-fg-muted">rows = surface expiries, cols = surface tenors</span>
        </div>
        {activeParam === 'beta' && (
          <div className="mb-2">
            <button
              type="button"
              onClick={handleBetaFillHalf}
              className="px-2 py-1 text-xs border border-line-strong rounded hover:bg-surface-sunken"
              title="Fill the entire β matrix with the textbook default 0.5"
            >
              Fill all with 0.5
            </button>
          </div>
        )}
        <Matrix2DEditor
          value={grid}
          onChange={(next) => writeGrid(activeParam, next)}
          rowLabels={rowLabels}
          colLabels={colLabels}
          rowAxisLabel="Expiry"
          colAxisLabel="Tenor"
          quoteIdOptions={quoteIdOptions}
          validateCell={validateForParam(activeParam)}
          ariaLabel={`SABR ${activeParam} grid editor`}
        />
        <p className="text-[11px] text-fg-disabled mt-2">
          Resize via the surface-axes editor above; β defaults to 0.5 across the whole grid. Sampling against the backend
          requires every cell to be a finite literal or a resolvable quote reference.
        </p>
      </div>
    </div>
  );
}
