import { useState } from 'react';
import type { TimeUnit } from '../../../../lib/types';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import PeriodGridEditor from '../inputs/PeriodGridEditor';

/**
 * Surface-axes editor: a thin wrapper around `PeriodGridEditor` that writes
 * directly to `surface.axes_expiries` and `surface.axes_tenors`. These are
 * the axes that drive the matrix editor's dimensions AND what
 * buildSwaptionVolWirePayload emits — keeping them paired in one block makes
 * the relationship visually obvious.
 */
export default function SurfaceAxesEditor({
  surface,
  onChange,
  title,
  helperText,
}: {
  surface: VolSurfaceSpec;
  onChange: (updater: (s: VolSurfaceSpec) => VolSurfaceSpec) => void;
  title: string;
  helperText: string;
}) {
  const [expiryN, setExpiryN] = useState(1);
  const [expiryUnit, setExpiryUnit] = useState<TimeUnit>('Years');
  const [tenorN, setTenorN] = useState(5);
  const [tenorUnit, setTenorUnit] = useState<TimeUnit>('Years');
  const expiries = surface.axes_expiries || [];
  const tenors = surface.axes_tenors || [];
  return (
    <div className="border border-line-strong rounded-lg p-3 space-y-2 bg-surface-raised">
      <div>
        <h3 className="text-xs font-semibold text-fg">{title}</h3>
        <p className="text-[11px] text-fg-disabled">{helperText}</p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-[11px] font-medium text-fg-secondary mb-1">Surface expiries</label>
          <PeriodGridEditor
            rows={expiries}
            setRows={(next) => onChange((s) => ({ ...s, axes_expiries: next }))}
            newN={expiryN}
            setNewN={setExpiryN}
            newUnit={expiryUnit}
            setNewUnit={setExpiryUnit}
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium text-fg-secondary mb-1">Surface tenors</label>
          <PeriodGridEditor
            rows={tenors}
            setRows={(next) => onChange((s) => ({ ...s, axes_tenors: next }))}
            newN={tenorN}
            setNewN={setTenorN}
            newUnit={tenorUnit}
            setNewUnit={setTenorUnit}
          />
        </div>
      </div>
    </div>
  );
}
