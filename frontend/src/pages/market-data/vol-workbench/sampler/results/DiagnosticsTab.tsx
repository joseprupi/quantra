import type { VolSurfaceSampleResult } from '../../../../../lib/quantra-types';
import type { SampleViews } from '../useSampleViews';

function Diag({ label, value }: { label: string; value?: string }) {
  return (
    <div className="p-2 border border-line rounded">
      <div className="text-fg-disabled">{label}</div>
      <div className="font-mono text-fg break-all">{value || '—'}</div>
    </div>
  );
}

/** The Diagnostics tab: what the engine used and the cube's axis checks. */
export default function DiagnosticsTab({ sample, views }: { sample: VolSurfaceSampleResult; views: SampleViews }) {
  const { cubeGeometry } = views;
  return (
    <div className="space-y-3 text-xs">
      <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
        <Diag label="ql_vol_type" value={sample.ql_vol_type} />
        <Diag label="canonical_strike_kind" value={sample.canonical_strike_kind} />
        <Diag label="requested_strike_axis" value={sample.requested_strike_axis} />
        <Diag label="allow_extrapolation_used" value={String(sample.allow_extrapolation_used)} />
        <Diag label="calendar_used" value={sample.calendar_used} />
        <Diag label="bdc_used" value={sample.business_day_convention_used} />
        <Diag label="expiry_kind" value={sample.expiry_kind} />
        <Diag label="n_expiries" value={String(sample.n_expiries ?? 0)} />
        <Diag label="n_tenors" value={String(sample.n_tenors ?? 0)} />
        <Diag label="n_strikes" value={String(sample.n_strikes ?? 0)} />
        <Diag label="x_axis_kind" value="tenorYears" />
        <Diag label="y_axis_kind" value="expiryYearFraction" />
        <Diag label="x_strictly_increasing" value={cubeGeometry ? String(cubeGeometry.xStrictlyIncreasing) : '—'} />
        <Diag label="y_strictly_increasing" value={cubeGeometry ? String(cubeGeometry.yStrictlyIncreasing) : '—'} />
        <Diag label="y_all_zero" value={cubeGeometry ? String(cubeGeometry.yAllZero) : '—'} />
        <Diag label="y_has_duplicates" value={cubeGeometry ? String(cubeGeometry.yHasDuplicates) : '—'} />
      </div>
      {cubeGeometry && (cubeGeometry.yAllZero || !cubeGeometry.yStrictlyIncreasing) && (
        <div className="p-3 bg-error-tint border border-error-line rounded-lg text-error">
          Expiry axis parsing failed (likely ISO date parsing) or produced non-increasing values.
        </div>
      )}
      {cubeGeometry && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          <Diag label="x_values" value={cubeGeometry.x.map(v => v.toFixed(6)).join(', ')} />
          <Diag label="y_values" value={cubeGeometry.y.map(v => v.toFixed(6)).join(', ')} />
        </div>
      )}
      {sample.error?.error_message && (
        <div className="p-3 bg-error-tint border border-error-line rounded-lg text-error">{sample.error.error_message}</div>
      )}
      <div className="overflow-auto border border-line rounded-lg">
        <table className="w-full text-xs">
          <thead className="bg-surface"><tr><th className="px-2 py-1 text-left">requested_expiry_grid_points</th><th className="px-2 py-1 text-left">expiries</th></tr></thead>
          <tbody>
            {(sample.requested_expiry_grid_points || []).map((x, i) => (
              <tr key={i} className="border-t border-line-subtle"><td className="px-2 py-1">{x}</td><td className="px-2 py-1">{sample.expiries?.[i] || ''}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
