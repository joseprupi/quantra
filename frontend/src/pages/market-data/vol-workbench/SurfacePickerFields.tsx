import { formStyles } from '../../../components/ui/formStyles';
import type { VolSurfaceSpec } from '../../../lib/storage/volSurfaces';
import { withDate } from '../../../lib/dateCoherence';
import type { SurfaceType } from './types';

/** Surface type + stored surface (or the unsaved draft) being sampled. */
export default function SurfacePickerFields({
  surfaceType,
  setSurfaceType,
  volId,
  draftSurface,
  filteredVolSurfaces,
  onSelectStoredSurface,
}: {
  surfaceType: SurfaceType;
  setSurfaceType: (type: SurfaceType) => void;
  volId: string;
  draftSurface: VolSurfaceSpec | null;
  filteredVolSurfaces: VolSurfaceSpec[];
  onSelectStoredSurface: (id: string) => void;
}) {
  const inputClass = formStyles.input;
  const labelClass = formStyles.label;
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelClass}>Surface Type</label>
          <select className={inputClass} value={surfaceType} onChange={e => setSurfaceType(e.target.value as SurfaceType)}>
            <option value="Swaption">Swaption</option>
            <option value="EquityBlack">EquityBlack</option>
          </select>
        </div>
        <div>
          <label className={labelClass}>Vol Surface Spec</label>
          <select
            className={inputClass}
            value={draftSurface ? '' : volId}
            onChange={e => onSelectStoredSurface(e.target.value)}
          >
            <option value="">{draftSurface ? '(unsaved draft)' : 'Select…'}</option>
            {filteredVolSurfaces.map(v => <option key={v.id} value={v.id}>{withDate(v.id, v.base?.reference_date)}</option>)}
          </select>
        </div>
      </div>
      <p className="text-xs text-fg-muted -mt-2">Stored surfaces define the model. Sampling generates the cube.</p>
    </>
  );
}
