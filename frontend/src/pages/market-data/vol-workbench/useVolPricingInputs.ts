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
  const [discountingCurveId, setDiscountingCurveId] = useState('');
  const [forwardingCurveId, setForwardingCurveId] = useState('');

  useEffect(() => {
    setCurveSets(getSavedCurveSets());
    indexStore.getAll().then(setAllIndices).catch(() => setAllIndices([]));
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

  /** Which curve is missing when the selected set does not forward the float index. */
  const forwardingCurveNote = useMemo(
    () =>
      swaption
        ? missingForwardingCurveNote(curveSet, resolvedCurves, floatIndexId, swapIndexId, curveSets, resolveCurveSetCurves)
        : null,
    [swaption, curveSet, resolvedCurves, floatIndexId, swapIndexId, curveSets],
  );

  useEffect(() => {
    if (!curveSet) return;
    if (!discountingCurveId || !availableCurveIds.includes(discountingCurveId)) {
      setDiscountingCurveId(discountCurveCandidates[0] || '');
    }
    if (!forwardingCurveId || !availableCurveIds.includes(forwardingCurveId)) {
      setForwardingCurveId(forwardCurveCandidates[0] || discountCurveCandidates[0] || '');
    }
  }, [
    curveSet,
    discountingCurveId,
    forwardingCurveId,
    availableCurveIds,
    discountCurveCandidates,
    forwardCurveCandidates,
  ]);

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
