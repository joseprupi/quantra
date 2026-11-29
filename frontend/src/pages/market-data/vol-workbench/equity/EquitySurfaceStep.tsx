// Step 3 (equity): the calibrated grid in the shared surface viewer (3D or
// heatmap, fitted vs extrapolated regions, the two linked slices).
import { useMemo } from 'react';
import SurfaceViewer from '../viewers/SurfaceViewer';
import { expiryTimes } from './expiryAxis';
import { useHideExtrapolation } from './extrapolationPref';
import { gridSurface } from './mapping';
import { fittedRegions } from './surfaceRegions';
import type { CalibrateResponse, FitQuote, OptionQuoteLine } from './types';
import { StepCard } from './ui';

export default function EquitySurfaceStep({
  result,
  ranOn,
  fitQuotes,
}: {
  result: CalibrateResponse | null;
  /** The sheet lines the shown calibration ran on (a sheet loaded later must not redraw its region). */
  ranOn: OptionQuoteLine[] | null;
  /** Market vols per quote of the last validate fit on this sheet (term-structure points). */
  fitQuotes?: FitQuote[] | null;
}) {
  const [hideExtrapolation, setHideExtrapolation] = useHideExtrapolation();
  const r = result?.result;
  const surface = useMemo(() => (r ? gridSurface(r) : null), [r]);
  const regions = useMemo(() => (r ? fittedRegions(r.expiries, ranOn) : null), [r, ranOn]);
  const surfaceTimes = useMemo(() => (surface && r ? expiryTimes(surface.expiries, r.expiries, result?.inputs?.as_of_date) : undefined), [surface, r, result]);
  const fwdByExpiry = useMemo(
    () => new Map((r?.expiries ?? []).filter((e) => typeof e.forward === 'number' && Number.isFinite(e.forward)).map((e) => [e.expiry, e.forward as number])),
    [r],
  );
  return (
    <StepCard step={3} title="Surface" subtitle="The calibrated grid: strike × expiry × vol, fitted region from the quotes the calibration used, the rest extrapolated." requestId={result?.request_id} testId="eq-surface-step">
      {!surface && <div className="text-xs text-fg-muted">Calibrate in step 2 first.</div>}
      {surface && surface.expiries.length > 0 && (
        <SurfaceViewer
          key={result?.request_id ?? 'slices'}
          surface={surface}
          times={surfaceTimes}
          regions={regions}
          forwards={fwdByExpiry}
          fitQuotes={fitQuotes}
          hideExtrapolation={hideExtrapolation}
          onHideExtrapolation={setHideExtrapolation}
          requestId={result?.request_id}
        />
      )}
    </StepCard>
  );
}
