import { NEW_SURFACE_CONSTANT_VOL } from '../../../../lib/volDefaults';
// Equity vol surfaces: the constant Black vol editor of the sampler area.
// Surfaces from option quotes (quotes -> implied forwards -> calibrate ->
// validate -> save) are the equity area, EquityVolWorkbench in this folder.
import { formStyles } from '../../../../components/ui/formStyles';
import type { VolShape, VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import { unsupportedSurfaceReason } from '../helpers';
import NumberField from '../../../../components/ui/NumberField';

/** Constant Black vol of an equity surface (other shapes are shown as unsupported). */
export default function EquityBlackEditor({
  selectedSurface,
  updateSelectedSurface,
}: {
  selectedSurface: VolSurfaceSpec;
  updateSelectedSurface: (updater: (surface: VolSurfaceSpec) => VolSurfaceSpec) => void;
}) {
  const inputClass = formStyles.input;
  const labelClass = formStyles.label;
  return (
    <div className="border border-line rounded-lg p-3 space-y-3 bg-surface">
      <h3 className="text-xs font-semibold text-fg">EquityBlack Surface Editor</h3>
      {unsupportedSurfaceReason(selectedSurface) && (
        <div className="p-2 text-xs bg-warn-tint border border-warn-line rounded text-warn" role="alert">
          {unsupportedSurfaceReason(selectedSurface)}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelClass}>Shape</label>
          <select
            className={inputClass}
            value={selectedSurface.base?.shape || 'Constant'}
            onChange={e => updateSelectedSurface(s => ({
              ...s,
              payload_type: 'BlackVolSpec',
              base: {
                ...s.base,
                shape: e.target.value as VolShape,
                constant_vol: s.base?.constant_vol ?? NEW_SURFACE_CONSTANT_VOL.EquityBlack,
              },
            }))}
          >
            <option value="Constant">Constant</option>
            {(selectedSurface.base?.shape || 'Constant') !== 'Constant' && (
              <option value={selectedSurface.base?.shape} disabled>{selectedSurface.base?.shape} (not supported)</option>
            )}
          </select>
        </div>
        <div>
          <label className={labelClass} htmlFor="equity-constant-vol">Volatility (percent)</label>
          <NumberField
            id="equity-constant-vol"
            unit="%"
            inputClassName={`${inputClass} pr-7`}
            value={selectedSurface.base?.constant_vol ?? null}
            placeholder="Enter the volatility"
            disabled={(selectedSurface.base?.shape || 'Constant') !== 'Constant'}
            onChange={v => v !== null && updateSelectedSurface(s => ({
              ...s,
              payload_type: 'BlackVolSpec',
              base: { ...s.base, shape: 'Constant', constant_vol: v },
            }))}
          />
        </div>
      </div>
    </div>
  );
}
