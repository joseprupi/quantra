import { formStyles } from '../../../../components/ui/formStyles';
import SwapIndexConventionsEditor from '../../../../components/market-data/SwapIndexConventionsEditor';
import { swapIndexConventionProblems } from '../../../../lib/swapIndexConventions';
import type { VolSurfaceSpec } from '../../../../lib/storage/volSurfaces';
import { withDate } from '../../../../lib/dateCoherence';
import type { OutputMode, SamplingPreset, StrikeAxis, SurfaceType } from '../types';
import type { VolPricingInputs } from '../useVolPricingInputs';
import type { SamplerConfig } from './useSamplerConfig';

/**
 * Sampling preset, output mode and strike axis; the curve set, float index
 * and swap index conventions; the discounting / forwarding curves when the
 * surface needs ATM forwards.
 */
export default function SamplingSetupFields({
  config,
  pricing,
  surfaceType,
  selectedSurface,
}: {
  config: SamplerConfig;
  pricing: VolPricingInputs;
  surfaceType: SurfaceType;
  selectedSurface: VolSurfaceSpec | null;
}) {
  const inputClass = formStyles.input;
  const labelClass = formStyles.label;
  const { samplingPreset, setSamplingPreset, outputMode, setOutputMode, strikeAxis, setStrikeAxis, spreadAxisSupported } = config;
  const {
    curveSets,
    forwardingCurveNote,
    selectedCurveSetId,
    setSelectedCurveSetId,
    floatIndexId,
    setFloatIndexId,
    floatIndexOptions,
    floatIndexDef,
    swapIndexId,
    swapIndexConventions,
    marketConventions,
    conventionsEdited,
    setConventionOverride,
    discountingCurveId,
    setDiscountingCurveId,
    forwardingCurveId,
    setForwardingCurveId,
    availableCurveIds,
    discountCurveCandidates,
    forwardCurveCandidates,
  } = pricing;
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelClass}>Sampling Preset</label>
          <select className={inputClass} value={samplingPreset} onChange={e => setSamplingPreset(e.target.value as SamplingPreset)}>
            <option value="Fast">Fast</option>
            <option value="Standard">Standard</option>
            <option value="HQ">HQ</option>
          </select>
        </div>
        <div>
          <label className={labelClass}>Output Mode</label>
          <select className={inputClass} value={surfaceType === 'EquityBlack' ? 'Cube' : outputMode} onChange={e => setOutputMode(e.target.value as OutputMode)} disabled={surfaceType === 'EquityBlack'}>
            <option value="Cube">Cube</option>
            <option value="SmileSlice">SmileSlice</option>
          </select>
        </div>
        <div>
          <label className={labelClass}>Strike Axis</label>
          <select className={inputClass} value={surfaceType === 'EquityBlack' ? 'AbsoluteStrike' : strikeAxis} onChange={e => setStrikeAxis(e.target.value as StrikeAxis)} disabled={!spreadAxisSupported}>
            <option value="AbsoluteStrike">AbsoluteStrike</option>
            <option value="SpreadFromATM" disabled={!spreadAxisSupported}>SpreadFromATM</option>
          </select>
          {!spreadAxisSupported && surfaceType === 'Swaption' && (
            <p className="text-xs text-fg-disabled mt-1">SpreadFromATM sampling is available for smile cubes quoted as spreads from the ATM forward.</p>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelClass}>Curve Set</label>
          <select className={inputClass} value={selectedCurveSetId} onChange={e => setSelectedCurveSetId(e.target.value)}>
            <option value="">Select…</option>
            {curveSets.map(cs => <option key={cs.id} value={cs.id}>{withDate(cs.name, cs.as_of_date)}</option>)}
          </select>
          {curveSets.length === 0 && (
            <p className="text-xs text-error mt-1">No curve sets loaded. Import or create one to run sampling.</p>
          )}
          {surfaceType === 'Swaption' && forwardingCurveNote ? (
            <p role="status" className="text-xs text-warn mt-1" data-testid="sampler-forwarding-note">{forwardingCurveNote}</p>
          ) : null}
        </div>
        {surfaceType === 'Swaption' ? (
          <div>
            <label className={labelClass}>Float Index ID</label>
            <select className={inputClass} value={floatIndexId} onChange={e => setFloatIndexId(e.target.value)} disabled={floatIndexOptions.length === 0}>
              <option value="">{floatIndexOptions.length === 0 ? 'No indices available' : 'Select…'}</option>
              {floatIndexOptions.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
          </div>
        ) : (
          <div />
        )}
      </div>
      {surfaceType === 'Swaption' && (
        <SwapIndexConventionsEditor
          swapIndexId={swapIndexId}
          conventions={swapIndexConventions}
          source={marketConventions.source}
          edited={conventionsEdited}
          onChange={(next) => setConventionOverride({ floatIndexId, conventions: next })}
          onReset={() => setConventionOverride(null)}
          problems={swapIndexConventionProblems(
            swapIndexConventions,
            floatIndexDef,
            selectedSurface?.base?.shape === 'SabrCalibrate' ? 'sabrCalibrate' : 'sample',
          )}
        />
      )}

      {spreadAxisSupported && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelClass}>Discounting Curve ID</label>
            <select className={inputClass} value={discountingCurveId} onChange={e => setDiscountingCurveId(e.target.value)} disabled={availableCurveIds.length === 0}>
              <option value="">{availableCurveIds.length === 0 ? 'Select a curve set first' : 'Select curve…'}</option>
              {discountCurveCandidates.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
          </div>
          <div>
            <label className={labelClass}>Forwarding Curve ID</label>
            <select className={inputClass} value={forwardingCurveId} onChange={e => setForwardingCurveId(e.target.value)} disabled={availableCurveIds.length === 0}>
              <option value="">{availableCurveIds.length === 0 ? 'Select a curve set first' : 'Select curve…'}</option>
              {forwardCurveCandidates.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
          </div>
        </div>
      )}
      {spreadAxisSupported && strikeAxis === 'SpreadFromATM' && (
        <p className="text-xs text-fg-disabled -mt-2">
          Curve IDs are required when strike axis is <span className="font-medium">SpreadFromATM</span>.
        </p>
      )}
    </>
  );
}
