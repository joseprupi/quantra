import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSavedCurveSets, resolveCurveSetCurves } from '../../../lib/storage/curveSets';
import { indexStore, storedToRateIndexDef, type StoredIndexSpec } from '../../../lib/storage/indices';
import { marketSwapIndexConventions, type SwapIndexConventions } from '../../../lib/swapIndexConventions';
import type { CurveSet, TimeUnit } from '../../../lib/types';
import {
  curvesForwardingIndex,
  indexCurrency,
  missingForwardingCurveNote,
  pickCurveSetForIndex,
  pickDiscountingCurve,
  pickForwardingCurve,
  pickDefaultFloatIndex,
  rateFloatIndexOptions,
  swapIndexCurrency,
  swapIndexIdForIndex,
} from './helpers';
import { periodToYears } from './format';

/**
 * The market the workbench samples and calibrates against: the curve set and
 * its curves (discounting / forwarding picks), the registered indices, the
 * swaption underlying (swap index + float index) and the swap index
 * conventions (market defaults of the float index, editable by the user).
 */
export function useVolPricingInputs({
  selectedSurfaceShape,
  swaption = true,
}: {
  selectedSurfaceShape: string | undefined;
  /** Swaption surfaces: the curve set must forward the float index (default true). */
  swaption?: boolean;
}) {
  const [curveSets, setCurveSets] = useState<CurveSet[]>([]);
  const [allIndices, setAllIndices] = useState<StoredIndexSpec[]>([]);
  const [selectedCurveSetId, setSelectedCurveSetIdState] = useState('');
  // Until the user (or a saved surface's provenance) picks a curve set, the
  // workbench picks one that forwards the float index.
  const curveSetChosen = useRef(false);
  const setSelectedCurveSetId = useCallback((id: string) => {
    curveSetChosen.current = true;
    setSelectedCurveSetIdState(id);
  }, []);
  const [swapIndexId, setSwapIndexId] = useState('EUR_SWAP_6M');
  const [floatIndexId, setFloatIndexId] = useState('EUR_6M');
  // A curve the user picked in the select; kept only for the curve set (and,
  // for forwards, the float index) it was picked on. Otherwise the curves
  // follow from the set's content (pickDiscountingCurve / pickForwardingCurve).
  const [discountChoice, setDiscountChoice] = useState<{ key: string; id: string } | null>(null);
  const [forwardChoice, setForwardChoice] = useState<{ key: string; id: string } | null>(null);
  const [indicesLoaded, setIndicesLoaded] = useState(false);

  useEffect(() => {
    setCurveSets(getSavedCurveSets());
    indexStore
      .getAll()
      .then(setAllIndices)
      .catch(() => setAllIndices([]))
      .finally(() => setIndicesLoaded(true));
  }, []);

  useEffect(() => {
    if (curveSets.length === 0) {
      if (selectedCurveSetId) setSelectedCurveSetIdState('');
      return;
    }
    const valid = !!selectedCurveSetId && curveSets.some(cs => cs.id === selectedCurveSetId);
    if (valid && curveSetChosen.current) return;
    if (!valid) curveSetChosen.current = false;
    const pick = swaption
      ? pickCurveSetForIndex(curveSets, floatIndexId, swapIndexCurrency(swapIndexId, allIndices), resolveCurveSetCurves)
      : curveSets[0];
    if (pick && pick.id !== selectedCurveSetId) setSelectedCurveSetIdState(pick.id);
  }, [curveSets, selectedCurveSetId, swaption, floatIndexId, swapIndexId, allIndices]);

  const curveSet = useMemo(() => curveSets.find(cs => cs.id === selectedCurveSetId) || null, [curveSets, selectedCurveSetId]);
  const resolvedCurves = useMemo(() => (curveSet ? resolveCurveSetCurves(curveSet) : []), [curveSet]);
  const availableCurveIds = useMemo(() => resolvedCurves.map(c => c.id), [resolvedCurves]);
  const discountCurveCandidates = useMemo(() => {
    if (!curveSet) return [];
    const discount = resolvedCurves.filter(c => c.role === 'discount').map(c => c.id);
    return discount.length ? discount : availableCurveIds;
  }, [curveSet, resolvedCurves, availableCurveIds]);
  const forwardCurveCandidates = useMemo(() => {
    if (!curveSet) return [];
    const forward = resolvedCurves.filter(c => c.role === 'forward').map(c => c.id);
    const base = forward.length ? forward : availableCurveIds;
    if (!swaption) return base;
    // The curve built on the float index comes first (the default pick).
    const onIndex = curvesForwardingIndex(resolvedCurves, floatIndexId).map(c => c.id);
    return [...onIndex, ...base.filter(id => !onIndex.includes(id))];
  }, [curveSet, resolvedCurves, availableCurveIds, swaption, floatIndexId]);
  // Only RATE indices can serve as a swap's floating leg. Inflation indices
  // (e.g. EUHICP_YY) are NOT valid float legs — the engine returns
  // "Unknown index id" for them and yields an empty surface. Restrict the
  // options (and thus the auto-select fallback below) to IBOR + Overnight.
  const floatIndexOptions = useMemo(() => rateFloatIndexOptions(allIndices), [allIndices]);
  // Swap index conventions: market defaults of the float index's currency
  // (fixed leg) + the index's own calendar / fixing days, editable by the
  // user. An edit is kept while the float index stays the same.
  const floatIndexDef = useMemo(() => {
    const stored = allIndices.find((i) => i.id === floatIndexId);
    return stored ? storedToRateIndexDef(stored) ?? undefined : undefined;
  }, [allIndices, floatIndexId]);
  const marketConventions = useMemo(() => marketSwapIndexConventions(floatIndexDef), [floatIndexDef]);
  const [conventionOverride, setConventionOverride] = useState<{ floatIndexId: string; conventions: SwapIndexConventions } | null>(null);
  const conventionsEdited = conventionOverride !== null && conventionOverride.floatIndexId === floatIndexId;
  const swapIndexConventions: SwapIndexConventions = conventionsEdited
    ? (conventionOverride as { conventions: SwapIndexConventions }).conventions
    : marketConventions.conventions;
  const swapIndexOptions = useMemo(() => {
    const options = new Set<string>();
    for (const idx of allIndices) {
      options.add(swapIndexIdForIndex(idx));
    }
    if (swapIndexId) options.add(swapIndexId);
    return Array.from(options).sort();
  }, [allIndices, swapIndexId]);

  const derivedCurveHorizonYears = useMemo(() => {
    if (!curveSet) return null;
    const years: number[] = [];
    for (const c of resolvedCurves) {
      for (const pt of c.points || []) {
        const p: any = (pt as any)?.point || {};
        if (p.tenor && typeof p.tenor.n === 'number' && p.tenor.unit) {
          years.push(periodToYears({ n: p.tenor.n, unit: p.tenor.unit as TimeUnit }));
          continue;
        }
        if (typeof p.tenor_number === 'number' && p.tenor_time_unit) {
          years.push(periodToYears({ n: p.tenor_number, unit: p.tenor_time_unit as TimeUnit }));
        }
      }
    }
    if (years.length === 0) return null;
    return Math.max(...years);
  }, [curveSet, resolvedCurves]);

  // Swaption forwards depend on the float index: no curve is chosen until the
  // registry is loaded and the float index is settled (otherwise a first pick
  // made on the placeholder index would forward on the discounting curve).
  const marketReady =
    !!curveSet &&
    (!swaption || (indicesLoaded && (floatIndexOptions.length === 0 || floatIndexOptions.includes(floatIndexId))));
  const discountKey = selectedCurveSetId;
  const forwardKey = `${selectedCurveSetId}|${swaption ? floatIndexId : ''}`;
  const defaultDiscountingCurveId = useMemo(() => pickDiscountingCurve(curveSet, resolvedCurves), [curveSet, resolvedCurves]);
  const discountingCurveId =
    discountChoice && discountChoice.key === discountKey && availableCurveIds.includes(discountChoice.id)
      ? discountChoice.id
      : defaultDiscountingCurveId;
  const forwardingPick = useMemo(
    () => pickForwardingCurve(curveSet, resolvedCurves, swaption ? floatIndexId : '', discountingCurveId),
    [curveSet, resolvedCurves, swaption, floatIndexId, discountingCurveId],
  );
  const userForward =
    forwardChoice && forwardChoice.key === forwardKey && availableCurveIds.includes(forwardChoice.id) ? forwardChoice.id : null;
  const forwardingCurveId = marketReady ? userForward ?? forwardingPick.id : '';
  const setDiscountingCurveId = useCallback((id: string) => setDiscountChoice({ key: discountKey, id }), [discountKey]);
  const setForwardingCurveId = useCallback((id: string) => setForwardChoice({ key: forwardKey, id }), [forwardKey]);
  /**
   * Restore a saved market (curve set, float index, curves) in one go: the
   * curve choices are keyed on the set and index being restored, not on the
   * ones on screen.
   */
  const restoreMarket = useCallback(
    (m: { curveSetId?: string; floatIndexId?: string; discountingCurveId?: string; forwardingCurveId?: string }) => {
      const cs = m.curveSetId ?? selectedCurveSetId;
      const fi = m.floatIndexId ?? floatIndexId;
      if (m.curveSetId) setSelectedCurveSetId(m.curveSetId);
      if (m.floatIndexId) setFloatIndexId(m.floatIndexId);
      if (m.discountingCurveId) setDiscountChoice({ key: cs, id: m.discountingCurveId });
      if (m.forwardingCurveId) setForwardChoice({ key: `${cs}|${swaption ? fi : ''}`, id: m.forwardingCurveId });
    },
    [selectedCurveSetId, floatIndexId, swaption, setSelectedCurveSetId],
  );

  const curveName = useCallback((id: string) => {
    const c = resolvedCurves.find(x => x.id === id);
    return c?.name || id;
  }, [resolvedCurves]);

  /**
   * One plain line when forwards do not come from a curve built on the float
   * index: which curve is missing, and which curve the forwards use instead.
   */
  const forwardingCurveNote = useMemo(() => {
    if (!swaption || !marketReady || !forwardingCurveId) return null;
    const missing = missingForwardingCurveNote(curveSet, resolvedCurves, floatIndexId, swapIndexId, curveSets, resolveCurveSetCurves);
    if (missing) return `${missing} Forwards now use “${curveName(forwardingCurveId)}”.`;
    const onIndex = curvesForwardingIndex(resolvedCurves, floatIndexId).map(c => c.id);
    if (!onIndex.includes(forwardingCurveId)) {
      return `Forwards use “${curveName(forwardingCurveId)}”, which is not built on ${floatIndexId}; “${curveName(onIndex[0])}” is.`;
    }
    return null;
  }, [swaption, marketReady, forwardingCurveId, curveSet, resolvedCurves, floatIndexId, swapIndexId, curveSets, curveName]);

  useEffect(() => {
    if (floatIndexOptions.length === 0) return;
    // Auto-switch to a non-OIS float index when the active surface is
    // SabrCalibrate. The backend rejects OIS underlyings for SabrCalibrate
    // in v1 and our pre-flight guard would otherwise fire on the first
    // auto-sample after opening such a surface — landing the user in an
    // error state before they've touched the dropdown. Prefer the first
    // IBOR-family index from the registry; users can still override.
    const surfaceIsSabrCalibrate = selectedSurfaceShape === 'SabrCalibrate';
    const currentIdx = allIndices.find((i) => i.id === floatIndexId);
    const needsSwitchForOis = surfaceIsSabrCalibrate && currentIdx?.type === 'Overnight';
    // A float index in another currency than the swap index is never kept.
    const swapCcy = swapIndexCurrency(swapIndexId, allIndices);
    const wrongCurrency = !!currentIdx && !!swapCcy && indexCurrency(currentIdx) !== swapCcy;
    if (!floatIndexOptions.includes(floatIndexId) || needsSwitchForOis || wrongCurrency) {
      // floatIndexOptions is already restricted to RATE indices (IBOR +
      // Overnight), so any pick here is a valid swap float leg — never an
      // inflation index. The float leg must also be COHERENT with the active
      // swap index (EUR_SWAP_6M ⇒ EURIBOR_6M, not the first IBOR EURIBOR_1M,
      // which has no forwarding curve → "Unknown index id" → empty surface);
      // pickDefaultFloatIndex matches on swapIndexId first, then falls back to
      // prefer-IBOR-then-Overnight. This also satisfies SabrCalibrate's
      // OIS-avoidance: it only lands on Overnight when no IBOR exists.
      const fallback = pickDefaultFloatIndex(allIndices, floatIndexOptions, swapIndexId);
      if (fallback && fallback !== floatIndexId) {
        setFloatIndexId(fallback);
      }
    }
  }, [floatIndexOptions, floatIndexId, allIndices, selectedSurfaceShape, swapIndexId]);

  useEffect(() => {
    if (swapIndexOptions.length > 0 && !swapIndexOptions.includes(swapIndexId)) {
      setSwapIndexId(swapIndexOptions[0]);
    }
  }, [swapIndexOptions, swapIndexId]);

  return {
    curveSets,
    selectedCurveSetId,
    setSelectedCurveSetId,
    curveSet,
    forwardingCurveNote,
    resolvedCurves,
    availableCurveIds,
    discountCurveCandidates,
    forwardCurveCandidates,
    discountingCurveId,
    setDiscountingCurveId,
    forwardingCurveId,
    setForwardingCurveId,
    restoreMarket,
    marketReady,
    derivedCurveHorizonYears,
    floatIndexOptions,
    floatIndexId,
    setFloatIndexId,
    floatIndexDef,
    swapIndexOptions,
    swapIndexId,
    setSwapIndexId,
    marketConventions,
    conventionsEdited,
    swapIndexConventions,
    setConventionOverride,
  };
}

export type VolPricingInputs = ReturnType<typeof useVolPricingInputs>;
