import { formStyles } from '../../../../components/ui/formStyles';
import type { SwaptionSurfaceKind } from '../types';
import type { VolPricingInputs } from '../useVolPricingInputs';
import type { VolSurfaceSelection } from '../useVolSurfaceSelection';
import AtmMatrixEditorBlock from './AtmMatrixEditorBlock';
import SabrCalibratePanel from './SabrCalibratePanel';
import SabrParamsEditorBlock from './SabrParamsEditorBlock';
import SmileCubeEditorBlock from './SmileCubeEditorBlock';

/**
 * Swaption surface editor: the kind (Constant / ATM matrix / smile cube /
 * SABR params / SABR calibrate), the swap index, and the editor of the kind.
 */
export default function SwaptionEditor({
  selection,
  pricing,
  quoteIdOptions,
  asOfDate,
  error,
}: {
  selection: VolSurfaceSelection;
  pricing: VolPricingInputs;
  quoteIdOptions: string[];
  asOfDate: string;
  /** The workbench error (the last sample's), a hint for a generic calibrate error. */
  error: string | null;
}) {
  const inputClass = formStyles.input;
  const labelClass = formStyles.label;
  const {
    surfaceType,
    swaptionKind,
    setSwaptionKind,
    selectedSurface,
    updateSelectedSurface,
    applyKindChangeToSurface,
    ensureSurfaceSaved,
    persistCalibrationCache,
    saveCalibratedSurface,
  } = selection;
  const {
    swapIndexId,
    setSwapIndexId,
    swapIndexOptions,
    swapIndexConventions,
    discountingCurveId,
    forwardingCurveId,
    curveSet,
    resolvedCurves,
    floatIndexId,
  } = pricing;
  return (
    <>
      {surfaceType === 'Swaption' && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelClass}>Swaption Surface Kind</label>
            <select
              className={inputClass}
              value={swaptionKind}
              onChange={e => {
                const nextKind = e.target.value as SwaptionSurfaceKind;
                setSwaptionKind(nextKind);
                // Write through to surface.base.shape and seed axes /
                // SABR grids on transition. updatedAt is bumped via
                // updateSelectedSurface so dirty-state tracking sees
                // the change.
                applyKindChangeToSurface(nextKind);
              }}
            >
              <option value="Constant">Constant</option>
              <option value="AtmMatrix">ATM Matrix</option>
              <option value="SmileCube">Smile Cube</option>
              <option value="SabrParams">SABR Params</option>
              <option value="SabrCalibrate">SABR Calibrate</option>
            </select>
          </div>
          <div>
            <label className={labelClass}>Swap Index ID</label>
            <select className={inputClass} value={swapIndexId} onChange={e => setSwapIndexId(e.target.value)} disabled={swapIndexOptions.length === 0}>
              <option value="">{swapIndexOptions.length === 0 ? 'No swap indices available' : 'Select…'}</option>
              {swapIndexOptions.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
          </div>
        </div>
      )}
      {surfaceType === 'Swaption' && swaptionKind === 'SmileCube' && selectedSurface && (
        <SmileCubeEditorBlock
          surface={selectedSurface}
          onChange={updateSelectedSurface}
          quoteIdOptions={quoteIdOptions}
        />
      )}
      {surfaceType === 'Swaption' && swaptionKind === 'AtmMatrix' && selectedSurface && (
        <AtmMatrixEditorBlock
          selectedSurface={selectedSurface}
          updateSelectedSurface={updateSelectedSurface}
          quoteIdOptions={quoteIdOptions}
        />
      )}
      {surfaceType === 'Swaption' && swaptionKind === 'SabrParams' && selectedSurface && (
        <SabrParamsEditorBlock
          surface={selectedSurface}
          onChange={updateSelectedSurface}
          quoteIdOptions={quoteIdOptions}
        />
      )}
      {surfaceType === 'Swaption' && swaptionKind === 'SabrCalibrate' && selectedSurface && (
        <SabrCalibratePanel
          surface={selectedSurface}
          onChange={updateSelectedSurface}
          quoteIdOptions={quoteIdOptions}
          swapIndexId={swapIndexId}
          swapIndexConventions={swapIndexConventions}
          discountingCurveId={discountingCurveId}
          forwardingCurveId={forwardingCurveId}
          curveSet={curveSet}
          resolvedCurves={resolvedCurves}
          floatIndexId={floatIndexId}
          asOfDate={asOfDate}
          sampleErrorHint={error}
          ensureSurfaceSaved={ensureSurfaceSaved}
          persistCalibrationCache={persistCalibrationCache}
          onCalibrationSaved={saveCalibratedSurface}
        />
      )}
    </>
  );
}
