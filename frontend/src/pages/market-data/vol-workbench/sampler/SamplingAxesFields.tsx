import { formStyles } from '../../../../components/ui/formStyles';
import type { TimeUnit } from '../../../../lib/types';
import { normalizeStrikeGrid } from '../format';
import PeriodGridEditor from '../inputs/PeriodGridEditor';
import StrikeGridEditor from '../inputs/StrikeGridEditor';
import type { GridType, SurfaceType } from '../types';
import type { SamplerConfig } from './useSamplerConfig';

/** The sampling axes: expiry grid (tenors or a date range), tenor grid, strike grid. */
export default function SamplingAxesFields({ config, surfaceType }: { config: SamplerConfig; surfaceType: SurfaceType }) {
  const inputClass = formStyles.input;
  const labelClass = formStyles.label;
  const {
    expiryGridType, setExpiryGridType,
    rangeEndDate, setRangeEndDate,
    expiryTenors, setExpiryTenors,
    newExpiryN, setNewExpiryN,
    newExpiryUnit, setNewExpiryUnit,
    rangeStepN, setRangeStepN,
    rangeStepUnit, setRangeStepUnit,
    rangeBusinessOnly, setRangeBusinessOnly,
    tenorGrid, setTenorGrid,
    newTenorN, setNewTenorN,
    newTenorUnit, setNewTenorUnit,
    strikeGridTemplate, setStrikeGridTemplate,
    strikeGrid, setStrikeGrid,
    newStrike, setNewStrike,
    strikeGridError,
  } = config;
  return (
    <>
      <div className="border-t border-line-subtle pt-3">
        <h3 className="text-xs font-semibold text-fg">Sampling axes — where to evaluate σ</h3>
        <p className="text-[11px] text-fg-disabled mb-2">
          These grids drive the sampler request (cube/slice queries), not the wire shape of the saved surface.
          For non-constant Swaption kinds the surface uses its own axes (configured above the matrix editor).
        </p>
        <label className={labelClass}>Expiry Grid</label>
        <div className="grid grid-cols-2 gap-3 mb-2">
          <select className={inputClass} value={expiryGridType} onChange={e => setExpiryGridType(e.target.value as GridType)}>
            <option value="TenorGrid">TenorGrid</option>
            <option value="RangeGrid">RangeGrid</option>
          </select>
          {expiryGridType === 'RangeGrid' && (
            <input className={inputClass} type="date" value={rangeEndDate} onChange={e => setRangeEndDate(e.target.value)} />
          )}
        </div>
        {expiryGridType === 'TenorGrid' && (
          <PeriodGridEditor
            rows={expiryTenors}
            setRows={setExpiryTenors}
            newN={newExpiryN}
            setNewN={setNewExpiryN}
            newUnit={newExpiryUnit}
            setNewUnit={setNewExpiryUnit}
          />
        )}
        {expiryGridType === 'RangeGrid' && (
          <div className="grid grid-cols-3 gap-2">
            <input type="number" className={inputClass} value={rangeStepN} onChange={e => setRangeStepN(Number(e.target.value) || 1)} />
            <select className={inputClass} value={rangeStepUnit} onChange={e => setRangeStepUnit(e.target.value as TimeUnit)}>
              <option value="Days">Days</option><option value="Weeks">Weeks</option><option value="Months">Months</option><option value="Years">Years</option>
            </select>
            <label className="text-xs text-fg-secondary flex items-center gap-2"><input type="checkbox" checked={rangeBusinessOnly} onChange={e => setRangeBusinessOnly(e.target.checked)} /> business days</label>
          </div>
        )}
      </div>

      {surfaceType === 'Swaption' && (
        <div>
          <label className={labelClass}>Tenor Grid (Swaption sampling)</label>
          <PeriodGridEditor
            rows={tenorGrid}
            setRows={setTenorGrid}
            newN={newTenorN}
            setNewN={setNewTenorN}
            newUnit={newTenorUnit}
            setNewUnit={setNewTenorUnit}
          />
        </div>
      )}

      <div>
        <label className={labelClass}>Strike Grid</label>
        <div className="grid grid-cols-2 gap-2 mb-2">
          <select
            className={inputClass}
            value={strikeGridTemplate}
            onChange={(e) => {
              const mode = e.target.value as 'custom' | 'normal' | 'lognormal';
              setStrikeGridTemplate(mode);
              if (mode === 'normal') setStrikeGrid(normalizeStrikeGrid([-0.02, -0.015, -0.01, -0.0075, -0.005, -0.0025, 0, 0.0025, 0.005, 0.0075, 0.01, 0.015, 0.02]));
              if (mode === 'lognormal') setStrikeGrid(normalizeStrikeGrid([0.005, 0.01, 0.015, 0.02, 0.025, 0.03, 0.04, 0.05]));
            }}
          >
            <option value="custom">Common grids (custom)</option>
            <option value="normal">Normal (spread grid)</option>
            <option value="lognormal">Lognormal (absolute rate grid)</option>
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2 mb-2">
          <button className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken" onClick={() => setStrikeGrid(normalizeStrikeGrid([-0.002, -0.001, 0, 0.001, 0.002]))}>ATM ±100/200bp</button>
          <button className="px-3 py-2 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken" onClick={() => setStrikeGrid(normalizeStrikeGrid([0.01, 0.015, 0.02, 0.025, 0.03]))}>Absolute rates</button>
        </div>
        <StrikeGridEditor strikes={strikeGrid} setStrikes={setStrikeGrid} newStrike={newStrike} setNewStrike={setNewStrike} />
        {strikeGridError && <p className="text-xs text-error mt-1">{strikeGridError}</p>}
        <p className="text-xs text-fg-disabled mt-1">Structured list, sorted automatically.</p>
      </div>
    </>
  );
}
