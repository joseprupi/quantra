import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import Matrix2DEditor, { type MatrixCell } from '../../../../components/ui/Matrix2DEditor';
import { atmHeatmapColor, periodLabel } from '../format';
import SurfaceAxesEditor from './SurfaceAxesEditor';

/** ATM swaption vol matrix (expiry x tenor) on the surface's own axes. */
export default function AtmMatrixEditorBlock({
  selectedSurface,
  updateSelectedSurface,
  quoteIdOptions,
}: {
  selectedSurface: VolSurfaceSpec;
  updateSelectedSurface: (updater: (surface: VolSurfaceSpec) => VolSurfaceSpec) => void;
  quoteIdOptions: string[];
}) {
  return (
    <div className="border border-line rounded-lg p-3 space-y-3 bg-surface">
      <SurfaceAxesEditor
        surface={selectedSurface}
        onChange={updateSelectedSurface}
        title="Surface axes — define the ATM matrix dimensions"
        helperText="These periods become the rows (expiry) and columns (tenor) of the saved matrix and are what the wire payload sends. They are independent of the sampling axes below."
      />
      <div className="flex items-baseline justify-between">
        <h3 className="text-xs font-semibold text-fg">
          ATM Matrix (decimal vols)
        </h3>
        <span className="text-[11px] text-fg-muted">rows = surface expiries, cols = surface tenors</span>
      </div>
      <Matrix2DEditor
        value={(selectedSurface.grid || []) as MatrixCell[][]}
        onChange={(next) => updateSelectedSurface(s => ({ ...s, grid: next }))}
        rowLabels={(selectedSurface.axes_expiries || []).map(periodLabel)}
        colLabels={(selectedSurface.axes_tenors || []).map(periodLabel)}
        rowAxisLabel="Expiry"
        colAxisLabel="Tenor"
        quoteIdOptions={quoteIdOptions}
        validateCell={(cell) => {
          if (cell && typeof cell === 'object' && 'quoteId' in cell) {
            return cell.quoteId.trim().length === 0 ? 'quote id required' : null;
          }
          if (typeof cell === 'number') {
            if (!Number.isFinite(cell)) return null;
            if (cell < 0) return 'vol must be ≥ 0';
          }
          return null;
        }}
        colorScale={(v) => atmHeatmapColor(v)}
        ariaLabel="ATM matrix grid editor"
      />
      <p className="text-[11px] text-fg-disabled">
        Edit cells directly, paste TSV/CSV from a spreadsheet, or use the column/row fill handles. Resize via the surface-axes editor above; cells outside the new dimensions are dropped on the next save. A cell toggled to a quote reference is resolved from market data at the pricing date.
      </p>
    </div>
  );
}
