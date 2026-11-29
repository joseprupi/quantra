import { missingIndexIds } from '../../lib/builtinIndices';
// Curve Builder page - create, edit, and bootstrap yield curves
import { useState, useEffect, useMemo, useRef } from 'react';
import CurveChart from '../../components/curves/CurveChart';
import CurvePointEditor from '../../components/curves/CurvePointEditor';
import CurvePointsList from '../../components/curves/CurvePointsList';
import InflationCurveFields from '../../components/curves/InflationCurveFields';
import InflationCurveChart from '../../components/curves/InflationCurveChart';
import InflationPointEditor from '../../components/curves/InflationPointEditor';
import InflationPointsList from '../../components/curves/InflationPointsList';
import ErrorBanner from '../../components/ui/ErrorBanner';
import { formStyles } from '../../components/ui/formStyles';
import ValuePointsTable from '../../components/curves/ValuePointsTable';
import {
  AnyCurvePoint,
  Compounding,
  Curve,
  CurvePoint,
  CurveRole,
  Frequency,
  IndexDef,
  ValueCurvePoint,
  DAY_COUNTERS,
  HELPER_BOOTSTRAP_TRAITS,
  COMPOUNDINGS,
  FREQUENCIES,
  CURRENCIES,
  CALENDARS,
  BUSINESS_DAY_CONVENTIONS,
  TIME_UNITS,
  CURVE_ROLES,
  collectIndexRefIds,
  isTradeOwned,
  isValueBootstrapTrait,
  isValueCurvePoint,
} from '../../lib/types';
import {
  ValueQuantity,
  VALUE_QUANTITIES,
  anchorPoint,
  convertValuePoints,
  mapServerErrorToRows,
  pointValue,
  quantityForTrait,
  quantitySpec,
  splitStoredValuePoints,
  stampZeroConventions,
  validateValuePoints,
  allowedInterpolators,
  defaultInterpolatorFor,
} from '../../lib/valueCurves';
import { getCurveById, getSavedCurves } from '../../lib/storage/curves';
import { BootstrapCurveResult } from '../../lib/quantra-types';
import { orchestratorPost } from '../../lib/api/orchestrator';
import { indexDefWithSourceForApi, normalizeCurveForApi } from '../../lib/api-normalizers';
import { buildInflationCurveSpec, buildInflationIndexSpec, cloneDefaultInflationCurve, ensureInflationBaseFixings, getInflationMeasures, hasBaseFixings, PLACEHOLDER_BASE_FIXING } from '../../lib/inflation-curves';
import { indexStore, storedToRateIndexDef } from '../../lib/storage/indices';
import { defaultCurveReferenceDate } from '../../lib/asOfDate';
import { useAsOfDate } from '../../hooks/useAsOfDate';
import NumberField from '../../components/ui/NumberField';


interface TenorItem {
  n: number;
  unit: string;
}


async function resolveIndexDefsFromCurve(points: AnyCurvePoint[]): Promise<IndexDef[]> {
  const ids = collectIndexRefIds(points || []);
  if (ids.length === 0) return [];

  const savedSpecs = await indexStore.getAll();
  const result: IndexDef[] = [];
  const seen = new Set<string>();

  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);

    const saved = savedSpecs.find((spec) => spec.id === id);
    if (!saved) continue;
    const def = storedToRateIndexDef(saved);
    if (def) result.push(def);
  }

  return result;
}

/**
 * The body of the curve editor: settings, instruments or values, the
 * preview chart. The editor shell (CurveEditor) owns the id, the name,
 * loading, saving and history. The body initialises its fields from `curve`
 * when it mounts and reports every change as the next curve.
 */
export default function CurveBuilder({
  curve,
  pageMode,
  onChange,
}: {
  curve: Curve;
  pageMode: 'yield' | 'inflation';
  onChange: (update: (previous: Curve) => Curve) => void;
}) {
  // The curve as loaded: later changes come from this body, so the prop is read once.
  const [initialCurve] = useState(curve);
  const id = isBackendCurveId(initialCurve.id) ? initialCurve.id : undefined;
  const roleLocked = true;
  const isInflationPage = pageMode === 'inflation';
  
  // Curve metadata
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [currency, setCurrency] = useState('EUR');
  const [role, setRole] = useState<CurveRole>(isInflationPage ? 'inflation' : 'discount');
  const [discountCurveId, setDiscountCurveId] = useState('');
  const [dayCounter, setDayCounter] = useState('Actual365Fixed');
  const [interpolator, setInterpolator] = useState('LogLinear');
  const [bootstrapTrait, setBootstrapTrait] = useState('Discount');
  const [inflationCurve, setInflationCurve] = useState(() => cloneDefaultInflationCurve('EUR'));
  // New curves anchor on the global As-Of rolled back to a weekday (not UTC
  // "today": weekends are rejected by deposit helpers on engine >= 0.16.6).
  const [referenceDate, setReferenceDate] = useState(defaultCurveReferenceDate);
  // A new curve follows the header As-Of (which moves to the latest data date
  // once that is known) until the user sets the date.
  const referenceTouched = useRef(false);
  const { asOfDate: globalAsOf } = useAsOfDate();
  useEffect(() => {
    if (!id && !referenceTouched.current) setReferenceDate(defaultCurveReferenceDate());
  }, [globalAsOf, id]);
  const [availableDiscountCurves, setAvailableDiscountCurves] = useState<Curve[]>([]);
  
  // Curve points (bootstrap construction: rate helpers)
  const [points, setPoints] = useState<CurvePoint[]>([]);

  // Values construction ("Interpolate given values", engine Interpolated*).
  // valueRows = the EDITABLE rows; the pinned reference-date anchor is
  // assembled separately (DF fixed 1.0, zero / fwd = anchorValue).
  const [construction, setConstruction] = useState<'bootstrap' | 'values'>('bootstrap');
  const [valueQuantity, setValueQuantity] = useState<ValueQuantity>('zero');
  const [valueRows, setValueRows] = useState<ValueCurvePoint[]>([]);
  const [anchorValue, setAnchorValue] = useState<number | undefined>(undefined);
  const [zeroCompounding, setZeroCompounding] = useState<Compounding>('Continuous');
  const [zeroFrequency, setZeroFrequency] = useState<Frequency>('Annual');
  const [serverRowErrors, setServerRowErrors] = useState<Map<number, string>>(new Map());
  const isValuesMode = construction === 'values' && role !== 'inflation';
  const valueSpec = quantitySpec(valueQuantity);
  /** The trait actually persisted / sent: quantity-derived in values mode. */
  const activeTrait = isValuesMode ? valueSpec.trait : bootstrapTrait;
  // Forward value curves (InterpolatedFwd) cannot use log interpolators: the
  // engine rejects them. Offer only what the active trait accepts and move an
  // invalid choice to the trait default (Linear for forwards).
  const interpolatorOptions = allowedInterpolators(activeTrait);
  const interpolatorCoerced = !(interpolatorOptions as string[]).includes(interpolator);
  useEffect(() => {
    if (interpolatorCoerced) setInterpolator(defaultInterpolatorFor(activeTrait));
  }, [interpolatorCoerced, activeTrait]);
  
  // Grid options
  const [tenorGrid, setTenorGrid] = useState<TenorItem[]>([
    { n: 1, unit: 'Months' },
    { n: 3, unit: 'Months' },
    { n: 6, unit: 'Months' },
    { n: 1, unit: 'Years' },
    { n: 2, unit: 'Years' },
    { n: 5, unit: 'Years' },
    { n: 10, unit: 'Years' },
    { n: 30, unit: 'Years' },
  ]);
  const [tenorGridCalendar, setTenorGridCalendar] = useState('TARGET');
  const [tenorGridBdc, setTenorGridBdc] = useState('ModifiedFollowing');
  
  // Bootstrap results
  const [bootstrapResult, setBootstrapResult] = useState<BootstrapCurveResult | null>(null);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [lastRequest, setLastRequest] = useState<object | null>(null);
  const [showMeasure, setShowMeasure] = useState<'ZERO' | 'FWD' | 'DF'>('ZERO');
  const [showInflationMeasure, setShowInflationMeasure] = useState<'ZeroRate' | 'YoYRate'>('ZeroRate');
  const [showGridOptions, setShowGridOptions] = useState(false);
  
  // UI state
  const [showPointEditor, setShowPointEditor] = useState(false);
  const [editingPointIndex, setEditingPointIndex] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  /** The last inflation preview anchored on placeholder base fixings. */
  const [placeholderBase, setPlaceholderBase] = useState(false);
  const [initialised, setInitialised] = useState(false);
  const isInflationCurve = role === 'inflation';
  const visibleRoles = roleLocked
    ? CURVE_ROLES.filter((entry) => (pageMode === 'yield' ? entry.value !== 'inflation' : entry.value === 'inflation'))
    : CURVE_ROLES;
  
  // Initialise the fields from the curve the editor loaded (once per mount;
  // the shell remounts the body after a history restore or a discard).
  useEffect(() => {
    {
      const curve = initialCurve;
      if (curve) {
        setName(curve.name);
        setDescription(curve.description || '');
        setCurrency(curve.currency);
        setRole(curve.role || 'discount');
        setDiscountCurveId(curve.discount_curve_id || '');
        setDayCounter(curve.day_counter);
        setInterpolator(curve.interpolator);
        setInflationCurve(curve.inflation_curve || cloneDefaultInflationCurve(curve.currency));
        setReferenceDate(curve.reference_date);

        // Split the stored points into the two construction families. A
        // value curve (Interpolated* trait and/or value points) opens in
        // "Interpolate given values"; anything else opens in bootstrap mode.
        // (Legacy rows could carry an Interpolated* trait over HELPER points —
        // that combination was dead; it opens as a Discount bootstrap curve.)
        const storedValuePoints = (curve.points || []).filter(isValueCurvePoint);
        const storedHelperPoints = (curve.points || []).filter(
          (p): p is CurvePoint => !isValueCurvePoint(p),
        );
        const storedQuantity = quantityForTrait(curve.bootstrap_trait);
        if (storedValuePoints.length > 0 || (storedQuantity && storedHelperPoints.length === 0)) {
          const quantity: ValueQuantity =
            storedQuantity?.quantity ??
            (storedValuePoints[0]?.point_type === 'DiscountFactorPoint'
              ? 'df'
              : storedValuePoints[0]?.point_type === 'ForwardRatePoint'
                ? 'fwd'
                : 'zero');
          setConstruction('values');
          setValueQuantity(quantity);
          // First stored point = the pinned anchor; the rest are editable
          // rows (each keeps its stored tenor / date for display).
          const split = splitStoredValuePoints(storedValuePoints, curve.reference_date);
          setValueRows(split.rows);
          setAnchorValue(quantity === 'df' ? undefined : split.anchorValue);
          const firstZero = storedValuePoints.find(p => p.point_type === 'ZeroRatePoint');
          if (firstZero?.point_type === 'ZeroRatePoint') {
            if (firstZero.point.compounding) setZeroCompounding(firstZero.point.compounding);
            if (firstZero.point.frequency) setZeroFrequency(firstZero.point.frequency);
          }
          setBootstrapTrait('Discount');
        } else {
          setConstruction('bootstrap');
          setBootstrapTrait(
            isValueBootstrapTrait(curve.bootstrap_trait) ? 'Discount' : curve.bootstrap_trait,
          );
          setPoints(storedHelperPoints);
        }
      }
    }
    setInitialised(true);
    // Mount-time initialisation only.
  }, []);

  useEffect(() => {
    const saved = getSavedCurves().filter(c => c.role === 'discount' && c.id !== id && (!isTradeOwned(c) || c.id === initialCurve.discount_curve_id));
    setAvailableDiscountCurves(saved);
  }, [id]);

  useEffect(() => {
    setInflationCurve(prev => ({
      ...prev,
      index: { ...prev.index, currency },
    }));
  }, [currency]);

  useEffect(() => {
    if (role === 'inflation') {
      setShowInflationMeasure(inflationCurve.kind === 'YoYInflation' ? 'YoYRate' : 'ZeroRate');
    }
  }, [role, inflationCurve.kind]);
  
  // Clear bootstrap result when points change
  useEffect(() => {
    setBootstrapResult(null);
  }, [points, valueRows, anchorValue, construction, valueQuantity, zeroCompounding, zeroFrequency, inflationCurve, dayCounter, interpolator, bootstrapTrait, referenceDate, role]);

  // Server-mapped row errors are for the LAST preview attempt only.
  useEffect(() => {
    setServerRowErrors(new Map());
  }, [valueRows, anchorValue, valueQuantity, referenceDate]);

  /** Points as persisted / sent in values mode: the pinned reference-date
   * anchor first (DF fixed 1.0, zero / fwd the entered short-end value), then
   * the editable rows, zero conventions stamped on. */
  const effectiveValuePoints = useMemo(() => {
    const all = [anchorPoint(valueQuantity, referenceDate, anchorValue), ...valueRows];
    if (valueQuantity === 'zero') {
      return stampZeroConventions(all, zeroCompounding, zeroFrequency);
    }
    return all;
  }, [valueRows, anchorValue, valueQuantity, referenceDate, zeroCompounding, zeroFrequency]);

  // Client-side validation mirrors the backend's 422 rules; merged with any
  // rows the last server 422 mapped onto.
  const valueValidation = useMemo(
    () => validateValuePoints(effectiveValuePoints, valueQuantity, referenceDate),
    [effectiveValuePoints, valueQuantity, referenceDate],
  );
  const valueRowErrors = useMemo(() => {
    const merged = new Map(valueValidation.rowErrors);
    serverRowErrors.forEach((msg, i) => {
      if (!merged.has(i)) merged.set(i, msg);
    });
    return merged;
  }, [valueValidation, serverRowErrors]);

  const handleQuantityChange = (next: ValueQuantity) => {
    if (next === valueQuantity) return;
    const keepValues = quantitySpec(valueQuantity).percent === quantitySpec(next).percent;
    setValueRows(prev => convertValuePoints(prev, valueQuantity, next));
    setAnchorValue(prev => (keepValues ? prev : undefined));
    setValueQuantity(next);
  };

  const handleConstructionChange = (next: 'bootstrap' | 'values') => {
    setConstruction(next);
  };

  useEffect(() => {
    setShowPointEditor(false);
    setEditingPointIndex(null);
  }, [role]);
  
  const handleAddPoint = (point: CurvePoint) => {
    if (editingPointIndex !== null) {
      const newPoints = [...points];
      newPoints[editingPointIndex] = point;
      setPoints(newPoints);
      setEditingPointIndex(null);
    } else {
      setPoints([...points, point]);
    }
    setShowPointEditor(false);
  };
  
  const handleEditPoint = (index: number) => {
    setEditingPointIndex(index);
    setShowPointEditor(true);
  };
  
  const handleDeletePoint = (index: number) => {
    if (confirm('Delete this point?')) {
      setPoints(points.filter((_, i) => i !== index));
    }
  };

  const handleAddInflationPoint = (point: typeof inflationCurve.points[number]) => {
    const nextPoints = [...inflationCurve.points];
    if (editingPointIndex !== null) {
      nextPoints[editingPointIndex] = point;
    } else {
      nextPoints.push(point);
    }
    setInflationCurve(prev => ({ ...prev, points: nextPoints }));
    setShowPointEditor(false);
    setEditingPointIndex(null);
  };

  const handleEditInflationPoint = (index: number) => {
    setEditingPointIndex(index);
    setShowPointEditor(true);
  };

  const handleDeleteInflationPoint = (index: number) => {
    if (confirm('Delete this helper?')) {
      setInflationCurve(prev => ({ ...prev, points: prev.points.filter((_, i) => i !== index) }));
    }
  };
  
  // The preview service honours the tenor grid (tenors + calendar +
  // convention) only. It takes no zero / forward settings: ZERO is
  // continuously compounded and FWD instantaneous, on the curve day count
  // (engine defaults; the chart labels say so). Date-range grids were
  // silently replaced by a fixed ladder, so the option is gone.
  const tenorGridQuery = () => ({
    grid_type: 'TenorGrid',
    grid: {
      tenors: tenorGrid,
      calendar: tenorGridCalendar,
      business_day_convention: tenorGridBdc,
    },
  });

  const buildQuery = () => ({
    measures: ['DF', 'ZERO', 'FWD'],
    grid: tenorGridQuery(),
  });

  const buildInflationQuery = (curveId: string) => ({
    curve_id: curveId,
    measures: getInflationMeasures(inflationCurve.kind),
    grid: tenorGridQuery(),
  });
  
  const handleBootstrap = async () => {
    if (role === 'inflation') {
      if (inflationCurve.points.length === 0) {
        setError('Add at least one inflation helper to bootstrap');
        return;
      }
    } else if (isValuesMode) {
      if (valueRows.length === 0) {
        setError('Add at least one point to preview');
        return;
      }
      if (!valueValidation.ok) {
        setError('Fix the highlighted rows before previewing.');
        return;
      }
    } else if (points.length === 0) {
      setError('Add at least one curve point to bootstrap');
      return;
    }
    
    setBootstrapping(true);
    setError(null);
    
    try {
      const curveId = name.toLowerCase().replace(/\s+/g, '_') || 'curve';

      if (role === 'inflation') {
        // Inflation arm: build against `/v1/curve-preview` exactly like
        // the nominal arm. Helper `quote_id`s stay UNRESOLVED —
        // the orchestrator's md_resolution substitutes the value server-side, so
        // quote ids stay unresolved (buildInflationCurveSpec never resolves).
        const inflationCurveInput: Curve = {
          id: curveId,
          name,
          description,
          currency,
          role,
          discount_curve_id: discountCurveId || undefined,
          day_counter: dayCounter as Curve['day_counter'],
          interpolator: interpolator as Curve['interpolator'],
          bootstrap_trait: bootstrapTrait as Curve['bootstrap_trait'],
          reference_date: referenceDate,
          points: [],
          inflation_curve: {
            ...inflationCurve,
            index: { ...inflationCurve.index, currency },
          },
          createdAt: '',
          updatedAt: '',
        };

        const inflationCurveForApi = buildInflationCurveSpec(inflationCurveInput, referenceDate);
        // The index body is consumed verbatim (no market data) and needs at least
        // one base CPI fixing or the engine bootstrap fails. Without fixings of
        // its own the preview anchors on a placeholder level and says so.
        const indexSpecForPreview = buildInflationIndexSpec(inflationCurveInput);
        setPlaceholderBase(!hasBaseFixings(indexSpecForPreview));
        const inflationIndexForApi = ensureInflationBaseFixings(indexSpecForPreview, referenceDate);

        // The engine's inflation bootstrap discounts the helper legs on a
        // nominal term structure, so it requires at least one nominal curve in
        // `pricing.curves` (a bare inflation-only request fails with "curves is
        // required"). Resolve the selected discount curve from the store,
        // forward its points with quote_ids UNRESOLVED, and carry
        // any rate indices it references — mirroring the nominal arm + the
        // inflation-swap product.
        if (!discountCurveId) {
          setError('Select a nominal discount curve under Inflation Curve Settings — the inflation bootstrap discounts the helper legs on it.');
          setBootstrapping(false);
          return;
        }
        const nominalCurve = getCurveById(discountCurveId);
        if (!nominalCurve) {
          setError('The selected nominal discount curve is no longer available. Pick another under Inflation Curve Settings.');
          setBootstrapping(false);
          return;
        }
        const nominalForApi = normalizeCurveForApi({
          id: nominalCurve.id,
          day_counter: nominalCurve.day_counter,
          interpolator: nominalCurve.interpolator,
          bootstrap_trait: nominalCurve.bootstrap_trait,
          reference_date: nominalCurve.reference_date || referenceDate,
          points: nominalCurve.points,
        });
        const nominalIndices = await resolveIndexDefsFromCurve(nominalCurve.points);

        const request = {
          pricing: {
            as_of_date: referenceDate,
            ...(nominalIndices.length > 0 ? { indices: nominalIndices.map(indexDefWithSourceForApi) } : {}),
            curves: [nominalForApi],
            inflation_indices: [inflationIndexForApi],
            inflation_curves: [inflationCurveForApi],
          },
          queries: [buildInflationQuery(curveId)],
        };

        const result = await orchestratorPost<{ results: BootstrapCurveResult[] }>(
          '/v1/curve-preview',
          request,
        );

        if (result.ok && result.data?.results?.[0]) {
          const firstResult = result.data.results[0];
          setBootstrapResult(firstResult);
          setLastRequest(request);
          if (firstResult.error?.error_message) {
            setError(firstResult.error.error_message);
          }
        } else {
          setError(result.ok ? 'Bootstrap returned no results' : result.envelope.error);
          setLastRequest(null);
        }
        return;
      }

      const activePoints: AnyCurvePoint[] = isValuesMode ? effectiveValuePoints : points;
      const resolvedIndices = isValuesMode ? [] : await resolveIndexDefsFromCurve(activePoints);
      const referencedIds = collectIndexRefIds(activePoints);
      if (!isValuesMode && missingIndexIds(referencedIds, resolvedIndices).length > 0) {
        setError('This curve references indices that are not available. Add them in Market Data -> Indices.');
        setBootstrapping(false);
        return;
      }

      // quote_ids stay UNRESOLVED — the orchestrator resolves
      // them via the market-data server, same as product pricing.
      const curveForApi = normalizeCurveForApi({
        id: curveId,
        day_counter: dayCounter,
        interpolator: interpolator,
        bootstrap_trait: activeTrait,
        reference_date: referenceDate,
        points: activePoints,
      } as any);

      const request = {
        pricing: {
          as_of_date: referenceDate,
          ...(resolvedIndices.length > 0 ? { indices: resolvedIndices.map(indexDefWithSourceForApi) } : {}),
          curves: [curveForApi],
        },
        queries: [{
          curve_id: curveForApi.id,
          ...buildQuery(),
        }],
      };

      const result = await orchestratorPost<{ results: BootstrapCurveResult[] }>(
        '/v1/curve-preview',
        request,
      );

      if (result.ok && result.data?.results?.[0]) {
        const firstResult = result.data.results[0];
        setBootstrapResult(firstResult);
        setLastRequest(request);
        if (firstResult.error?.error_message) {
          setError(firstResult.error.error_message);
        }
      } else {
        // Error envelope: quote misses / translation problems arrive as
        // actionable 422 details from the orchestrator. In values mode, map
        // them onto table rows (unresolved quote ids, per-point rules).
        setError(result.ok ? 'Bootstrap returned no results' : result.envelope.error);
        setLastRequest(null);
        if (!result.ok && isValuesMode) {
          setServerRowErrors(
            mapServerErrorToRows(
              result.envelope.error,
              result.envelope.details,
              effectiveValuePoints,
            ),
          );
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bootstrap failed');
      setLastRequest(null);
    } finally {
      setBootstrapping(false);
    }
  };
  
  const handleDownloadRequest = () => {
    if (!lastRequest) return;
    const blob = new Blob([JSON.stringify(lastRequest, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name.toLowerCase().replace(/\s+/g, '-') || 'curve'}-request-${referenceDate}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };
  
  const handleDownloadBootstrap = () => {
    if (!bootstrapResult) return;
    
    // Build a nice downloadable format
    const downloadData = {
      curve_id: bootstrapResult.id,
      reference_date: bootstrapResult.reference_date,
      grid_type: 'tenor',
      grid_dates: bootstrapResult.grid_dates,
      pillar_dates: bootstrapResult.pillar_dates,
      series: bootstrapResult.series.map(s => ({
        measure: s.measure || 'DF',
        values: s.values,
      })),
      // Also include as a table format for easy CSV conversion
      table: bootstrapResult.grid_dates.map((date, i) => {
        const row: any = { date };
        bootstrapResult.series.forEach(s => {
          const measureName = s.measure || 'DF';
          row[measureName] = s.values[i];
        });
        return row;
      }),
    };
    
    const blob = new Blob([JSON.stringify(downloadData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name.toLowerCase().replace(/\s+/g, '-') || 'curve'}-bootstrap-${referenceDate}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };
  
  /** The curve as the fields describe it (what Save writes). */
  const builtCurve = useMemo<Curve>(() => {
    const activePoints: AnyCurvePoint[] = isValuesMode ? effectiveValuePoints : points;
    return {
      id: initialCurve.id,
      name,
      description: description.trim() || undefined,
      currency,
      role,
      discount_curve_id: discountCurveId || undefined,
      day_counter: dayCounter as Curve['day_counter'],
      interpolator: interpolator as Curve['interpolator'],
      bootstrap_trait: activeTrait as Curve['bootstrap_trait'],
      reference_date: referenceDate,
      points: isInflationCurve ? [] : activePoints,
      inflation_curve: isInflationCurve ? { ...inflationCurve, index: { ...inflationCurve.index, currency } } : undefined,
      createdAt: initialCurve.createdAt,
      updatedAt: initialCurve.updatedAt,
    };
  }, [initialCurve, name, description, currency, role, discountCurveId, dayCounter, interpolator, activeTrait, referenceDate, isValuesMode, effectiveValuePoints, points, isInflationCurve, inflationCurve]);

  // Report every change to the editor (the name and id belong to the shell).
  useEffect(() => {
    if (!initialised) return;
    onChange(previous => ({ ...builtCurve, id: previous.id, name: previous.name }));
  }, [builtCurve, initialised, onChange]);

  // Tenor grid management
  const addTenor = () => {
    setTenorGrid([...tenorGrid, { n: 1, unit: 'Years' }]);
  };
  
  const updateTenor = (index: number, field: 'n' | 'unit', value: number | string) => {
    const newGrid = [...tenorGrid];
    newGrid[index] = { ...newGrid[index], [field]: value };
    setTenorGrid(newGrid);
  };
  
  const removeTenor = (index: number) => {
    setTenorGrid(tenorGrid.filter((_, i) => i !== index));
  };
  
  const inputClass = formStyles.input;
  const labelClass = formStyles.label;
  
  return (
    <>
        {error ? <ErrorBanner error={error} title="Preview failed" onDismiss={() => setError(null)} /> : null}

        <div className="grid lg:grid-cols-3 gap-6">
          {/* Left column - Metadata & Points */}
          <div className="lg:col-span-2 space-y-6">
            {/* Curve metadata */}
            <div className="bg-surface-raised border border-line rounded-xl p-5">
              <h2 className="text-sm font-semibold text-fg mb-4">Curve Settings</h2>
              
              <div className="grid sm:grid-cols-2 gap-4">
                <div className="sm:col-span-2">
                  <label className={labelClass}>Description</label>
                  <input
                    type="text"
                    value={description}
                    onChange={e => setDescription(e.target.value)}
                    placeholder="Optional description"
                    className={inputClass}
                  />
                </div>
                
                <div>
                  <label className={labelClass}>Currency</label>
                  <select value={currency} onChange={e => setCurrency(e.target.value)} className={inputClass}>
                    {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                
                <div>
                  <label className={labelClass}>{roleLocked ? 'Curve Family' : 'Curve Role'}</label>
                  {pageMode === 'inflation' ? (
                    <>
                      <input value="Inflation" disabled className={`${inputClass} bg-surface-sunken text-fg-muted`} />
                      <p className="text-[10px] text-fg-disabled mt-1">
                        Dedicated inflation workspace.
                      </p>
                    </>
                  ) : (
                    <>
                      <select value={role} onChange={e => setRole(e.target.value as CurveRole)} className={inputClass}>
                        {visibleRoles.map(r => (
                          <option key={r.value} value={r.value}>{r.label}</option>
                        ))}
                      </select>
                      <p className="text-[10px] text-fg-disabled mt-1">
                        {CURVE_ROLES.find(r => r.value === role)?.description}
                      </p>
                    </>
                  )}
                </div>
                
                <div>
                  <label className={labelClass}>Reference Date</label>
                  <input
                    type="date"
                    value={referenceDate}
                    onChange={e => {
                      referenceTouched.current = true;
                      setReferenceDate(e.target.value);
                    }}
                    className={inputClass}
                  />
                </div>
                
                {!isInflationCurve && (
                  <>
                    <div className="sm:col-span-2">
                      <label className={labelClass}>Construction</label>
                      <div className="flex gap-2">
                        {([
                          { value: 'bootstrap', label: 'Bootstrap from instruments' },
                          { value: 'values', label: 'Interpolate given values' },
                        ] as { value: 'bootstrap' | 'values'; label: string }[]).map(({ value, label }) => (
                          <button
                            key={value}
                            type="button"
                            onClick={() => handleConstructionChange(value)}
                            className={`flex-1 px-3 py-2 text-xs font-medium rounded-lg transition-colors ${
                              construction === value
                                ? 'bg-accent text-accent-fg'
                                : 'bg-surface-sunken text-fg-secondary hover:bg-surface-hover'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <p className="text-[10px] text-fg-disabled mt-1">
                        {construction === 'bootstrap'
                          ? 'Bootstrap the curve from market instruments (deposits, swaps, OIS, ...)'
                          : 'Interpolate the curve directly from given zero rates, discount factors or forward rates'}
                      </p>
                    </div>

                    <div>
                      <label className={labelClass}>Day Counter</label>
                      <select value={dayCounter} onChange={e => setDayCounter(e.target.value)} className={inputClass}>
                        {DAY_COUNTERS.map(dc => <option key={dc} value={dc}>{dc}</option>)}
                      </select>
                    </div>

                    <div>
                      <label className={labelClass}>Interpolation</label>
                      <select value={interpolator} onChange={e => setInterpolator(e.target.value)} className={inputClass}>
                        {interpolatorOptions.map(i => <option key={i} value={i}>{i}</option>)}
                      </select>
                      {activeTrait === 'InterpolatedFwd' && (
                        <p className="text-xs text-fg-disabled mt-1">
                          Forward-rate curves use Linear, BackwardFlat or ForwardFlat (log interpolation of a forward cannot be integrated).
                        </p>
                      )}
                    </div>

                    {construction === 'bootstrap' ? (
                      <div className="sm:col-span-2">
                        <label className={labelClass}>Bootstrap Trait</label>
                        <select value={bootstrapTrait} onChange={e => setBootstrapTrait(e.target.value)} className={inputClass}>
                          {HELPER_BOOTSTRAP_TRAITS.map(bt => <option key={bt} value={bt}>{bt}</option>)}
                        </select>
                      </div>
                    ) : (
                      <>
                        <div className="sm:col-span-2">
                          <label className={labelClass}>Quantity</label>
                          <div className="flex gap-2">
                            {VALUE_QUANTITIES.map(q => (
                              <button
                                key={q.quantity}
                                type="button"
                                onClick={() => handleQuantityChange(q.quantity)}
                                className={`flex-1 px-3 py-2 text-xs font-medium rounded-lg transition-colors ${
                                  valueQuantity === q.quantity
                                    ? 'bg-accent text-accent-fg'
                                    : 'bg-surface-sunken text-fg-secondary hover:bg-surface-hover'
                                }`}
                              >
                                {q.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        {valueQuantity === 'zero' && (
                          <>
                            <div>
                              <label className={labelClass}>Compounding</label>
                              <select
                                value={zeroCompounding}
                                onChange={e => setZeroCompounding(e.target.value as Compounding)}
                                className={inputClass}
                              >
                                {COMPOUNDINGS.map(c => <option key={c} value={c}>{c}</option>)}
                              </select>
                            </div>
                            <div>
                              <label className={labelClass}>Frequency</label>
                              <select
                                value={zeroFrequency}
                                onChange={e => setZeroFrequency(e.target.value as Frequency)}
                                className={inputClass}
                              >
                                {FREQUENCIES.map(f => <option key={f} value={f}>{f}</option>)}
                              </select>
                              <p className="text-[10px] text-fg-disabled mt-1">
                                One quoting convention for the whole curve.
                              </p>
                            </div>
                          </>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
            
            {isInflationCurve ? (
              <>
                <InflationCurveFields
                  currency={currency}
                  config={inflationCurve}
                  discountCurveId={discountCurveId}
                  availableDiscountCurves={availableDiscountCurves}
                  onChange={setInflationCurve}
                  onChangeDiscountCurveId={(curveId) => setDiscountCurveId(curveId || '')}
                />
                <div className="bg-surface-raised border border-line rounded-xl p-5">
                  <div className="flex items-center justify-between mb-4">
                    <h2 className="text-sm font-semibold text-fg">
                      Inflation Helpers ({inflationCurve.points.length})
                    </h2>
                    <button
                      onClick={() => {
                        setEditingPointIndex(null);
                        setShowPointEditor(true);
                      }}
                      className="px-3 py-1.5 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover transition-colors flex items-center gap-1"
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                      </svg>
                      Add Helper
                    </button>
                  </div>

                  {showPointEditor ? (
                    <InflationPointEditor
                      point={editingPointIndex !== null ? inflationCurve.points[editingPointIndex] : undefined}
                      kind={inflationCurve.kind}
                      defaultObservationLag={inflationCurve.index.observation_lag}
                      defaultCalendar={inflationCurve.calendar}
                      defaultPaymentConvention={inflationCurve.business_day_convention}
                      defaultDayCounter={inflationCurve.day_counter}
                      defaultDiscountCurveId={discountCurveId || undefined}
                      availableDiscountCurves={availableDiscountCurves}
                      onSave={handleAddInflationPoint}
                      onCancel={() => {
                        setShowPointEditor(false);
                        setEditingPointIndex(null);
                      }}
                    />
                  ) : (
                    <InflationPointsList
                      points={inflationCurve.points}
                      onEdit={handleEditInflationPoint}
                      onDelete={handleDeleteInflationPoint}
                    />
                  )}
                </div>
              </>
            ) : isValuesMode ? (
              <div className="bg-surface-raised border border-line rounded-xl p-5">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-sm font-semibold text-fg">
                    Curve Values ({effectiveValuePoints.length})
                  </h2>
                  <span className="text-[11px] text-fg-disabled">
                    {valueSpec.percent ? 'values in percent' : 'raw discount factors'}
                  </span>
                </div>
                <ValuePointsTable
                  quantity={valueQuantity}
                  rows={valueRows}
                  onRowsChange={setValueRows}
                  anchorValue={anchorValue}
                  onAnchorValueChange={setAnchorValue}
                  referenceDate={referenceDate}
                  rowErrors={valueRowErrors}
                />
              </div>
            ) : (
              <div className="bg-surface-raised border border-line rounded-xl p-5">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-sm font-semibold text-fg">
                    Curve Points ({points.length})
                  </h2>
                  <button
                    onClick={() => {
                      setEditingPointIndex(null);
                      setShowPointEditor(true);
                    }}
                    className="px-3 py-1.5 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover transition-colors flex items-center gap-1"
                  >
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                    </svg>
                    Add Instrument
                  </button>
                </div>

                {showPointEditor ? (
                  <CurvePointEditor
                    point={editingPointIndex !== null ? points[editingPointIndex] : undefined}
                    onSave={handleAddPoint}
                    onCancel={() => {
                      setShowPointEditor(false);
                      setEditingPointIndex(null);
                    }}
                  />
                ) : (
                  <CurvePointsList
                    points={points}
                    onEdit={handleEditPoint}
                    onDelete={handleDeletePoint}
                  />
                )}
              </div>
            )}
          </div>
          
          {/* Right column - Visualization */}
          <div className="space-y-6">
            {/* Chart with measure selector */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <div className="flex gap-1">
                  {isInflationCurve
                    ? (['ZeroRate', 'YoYRate'] as const).map(m => (
                        <button
                          key={m}
                          onClick={() => setShowInflationMeasure(m)}
                          className={`px-2 py-1 text-xs font-medium rounded ${
                            showInflationMeasure === m
                              ? 'bg-accent text-accent-fg'
                              : 'bg-surface-sunken text-fg-muted hover:bg-surface-hover'
                          }`}
                        >
                          {m === 'ZeroRate' ? 'Zero' : 'YoY'}
                        </button>
                      ))
                    : (['ZERO', 'FWD', 'DF'] as const).map(m => (
                        <button
                          key={m}
                          onClick={() => setShowMeasure(m)}
                          className={`px-2 py-1 text-xs font-medium rounded ${
                            showMeasure === m
                              ? 'bg-accent text-accent-fg'
                              : 'bg-surface-sunken text-fg-muted hover:bg-surface-hover'
                          }`}
                        >
                          {m === 'ZERO' ? 'Zero' : m === 'FWD' ? 'Forward' : 'DF'}
                        </button>
                      ))}
                </div>
                <div className="flex gap-1">
                  {lastRequest && (
                    <button
                      onClick={handleDownloadRequest}
                      className="px-2 py-1 text-xs font-medium text-accent bg-surface-sunken border border-line rounded hover:bg-surface-hover transition-colors flex items-center gap-1"
                      title="Download API request JSON"
                    >
                      <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4" />
                      </svg>
                      Request
                    </button>
                  )}
                  {bootstrapResult && (
                    <button
                      onClick={handleDownloadBootstrap}
                      className="px-2 py-1 text-xs font-medium text-fg-secondary bg-surface-raised border border-line-strong rounded hover:bg-surface-sunken transition-colors flex items-center gap-1"
                      title="Download bootstrapped curve"
                    >
                      <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                      </svg>
                      Results
                    </button>
                  )}
                  <button
                    onClick={handleBootstrap}
                    disabled={bootstrapping || (isInflationCurve ? inflationCurve.points.length === 0 : isValuesMode ? valueRows.length === 0 : points.length === 0)}
                    className="px-3 py-1 text-xs font-medium text-accent-fg bg-accent rounded hover:bg-accent-hover disabled:opacity-50 transition-colors flex items-center gap-1"
                  >
                    {bootstrapping ? (
                      <>
                        <div className="w-3 h-3 border border-white border-t-transparent rounded-full animate-spin" />
                        {isValuesMode ? 'Previewing...' : 'Bootstrapping...'}
                      </>
                    ) : (
                      <>
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                        </svg>
                        {isValuesMode ? 'Preview' : 'Bootstrap'}
                      </>
                    )}
                  </button>
                </div>
              </div>
              {isInflationCurve && placeholderBase && bootstrapResult ? (
                <p className="mb-3 rounded-lg border border-warn-line bg-warn-tint px-3 py-2 text-xs text-warn" role="note" data-testid="placeholder-base-fixings">
                  The inflation index has no CPI fixings, so this preview anchors the curve on a placeholder base level of{' '}
                  {PLACEHOLDER_BASE_FIXING} for the last four months. The zero-coupon rates do not depend on it; CPI levels shown are
                  relative to that placeholder, not to the published index. Add fixings to the index for real levels.
                </p>
              ) : null}
              {isInflationCurve ? (
                <InflationCurveChart
                  points={inflationCurve.points}
                  bootstrapResult={bootstrapResult}
                  height={320}
                  showMeasure={showInflationMeasure}
                />
              ) : (
                <CurveChart
                  points={isValuesMode ? effectiveValuePoints : points}
                  bootstrapResult={bootstrapResult}
                  height={320}
                  showMeasure={showMeasure}
                  referenceDate={referenceDate}
                />
              )}
            </div>
            
            {/* Grid Options */}
            <div className="bg-surface-raised border border-line rounded-xl p-5">
              <div 
                className="flex items-center justify-between cursor-pointer"
                onClick={() => setShowGridOptions(!showGridOptions)}
              >
                <h3 className="text-sm font-semibold text-fg">Grid Options</h3>
                <svg 
                  className={`w-4 h-4 text-fg-muted transition-transform ${showGridOptions ? 'rotate-180' : ''}`} 
                  fill="none" viewBox="0 0 24 24" stroke="currentColor"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </div>
              
              {showGridOptions && (
                <div className="mt-4 space-y-4">
                  <p className="text-xs text-fg-disabled">
                    Values are returned at the tenors below from the reference date (calendar and convention applied).
                    Date-range sampling is not supported by the preview service.
                  </p>
                  
                  {/* Tenor Grid options */}
                    <div className="space-y-3 pt-3 border-t border-line">
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className={labelClass}>Calendar</label>
                          <select 
                            value={tenorGridCalendar} 
                            onChange={e => setTenorGridCalendar(e.target.value)} 
                            className={`${inputClass} text-xs`}
                          >
                            {CALENDARS.map(c => <option key={c} value={c}>{c}</option>)}
                          </select>
                        </div>
                        <div>
                          <label className={labelClass}>Convention</label>
                          <select 
                            value={tenorGridBdc} 
                            onChange={e => setTenorGridBdc(e.target.value)} 
                            className={`${inputClass} text-xs`}
                          >
                            {BUSINESS_DAY_CONVENTIONS.map(b => <option key={b} value={b}>{b}</option>)}
                          </select>
                        </div>
                      </div>
                      
                      <div>
                        <label className={labelClass}>Tenors</label>
                        <div className="space-y-1 max-h-32 overflow-y-auto">
                          {tenorGrid.map((tenor, i) => (
                            <div key={i} className="flex gap-1 items-center">
                              <NumberField
                                integer
                                min={1}
                                size="sm"
                                value={tenor.n}
                                onChange={v => v !== null && v > 0 && updateTenor(i, 'n', v)}
                                className="w-16 shrink-0"
                                aria-label={`Grid tenor ${i + 1} length`}
                              />
                              <select
                                value={tenor.unit}
                                onChange={e => updateTenor(i, 'unit', e.target.value)}
                                className="flex-1 px-2 py-1 text-xs border border-line-strong rounded"
                              >
                                {TIME_UNITS.map(u => <option key={u} value={u}>{u}</option>)}
                              </select>
                              <button
                                onClick={() => removeTenor(i)}
                                className="p-1 text-fg-disabled hover:text-error"
                              >
                                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                                </svg>
                              </button>
                            </div>
                          ))}
                        </div>
                        <button
                          onClick={addTenor}
                          className="mt-2 text-xs text-accent hover:underline"
                        >
                          + Add tenor
                        </button>
                      </div>
                    </div>
                  
                </div>
              )}
            </div>
            
            {/* Quick stats */}
            <div className="bg-surface-raised border border-line rounded-xl p-5">
              <h3 className="text-sm font-semibold text-fg mb-3">Summary</h3>
              <div className="space-y-2 text-sm">
                {isInflationCurve ? (
                  <>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Total Helpers</span>
                      <span className="font-medium">{inflationCurve.points.length}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Curve Kind</span>
                      <span className="font-medium">{inflationCurve.kind === 'YoYInflation' ? 'YoY' : 'Zero'}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Index ID</span>
                      <span className="font-medium">{inflationCurve.index.id || '—'}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Discount Curve</span>
                      <span className="font-medium">{discountCurveId || 'None'}</span>
                    </div>
                    {inflationCurve.points.length > 0 && (() => {
                      const rates = inflationCurve.points
                        .map(point => point.point.quote_value)
                        .filter((value): value is number => value != null && !isNaN(value));
                      if (rates.length === 0) return null;
                      return (
                        <>
                          <hr className="border-line my-2" />
                          <div className="flex justify-between">
                            <span className="text-fg-muted">Lowest Quote</span>
                            <span className="font-mono">{(Math.min(...rates) * 100).toFixed(3)}%</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-fg-muted">Highest Quote</span>
                            <span className="font-mono">{(Math.max(...rates) * 100).toFixed(3)}%</span>
                          </div>
                        </>
                      );
                    })()}
                  </>
                ) : isValuesMode ? (
                  <>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Construction</span>
                      <span className="font-medium">Given values</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Quantity</span>
                      <span className="font-medium">{valueSpec.label}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Points</span>
                      <span className="font-medium">{effectiveValuePoints.length}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Quote references</span>
                      <span className="font-medium">{valueRows.filter(p => !!p.point.quote_id).length}</span>
                    </div>
                    {(() => {
                      const values = effectiveValuePoints
                        .map(pointValue)
                        .filter((v): v is number => v !== undefined && !Number.isNaN(v));
                      if (values.length === 0) return null;
                      const fmt = (v: number) =>
                        valueSpec.percent ? `${(v * 100).toFixed(3)}%` : v.toFixed(4);
                      return (
                        <>
                          <hr className="border-line my-2" />
                          <div className="flex justify-between">
                            <span className="text-fg-muted">Lowest Value</span>
                            <span className="font-mono">{fmt(Math.min(...values))}</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-fg-muted">Highest Value</span>
                            <span className="font-mono">{fmt(Math.max(...values))}</span>
                          </div>
                        </>
                      );
                    })()}
                  </>
                ) : (
                  <>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Total Instruments</span>
                      <span className="font-medium">{points.length}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Deposits</span>
                      <span className="font-medium">{points.filter(p => p.point_type === 'DepositHelper').length}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Swaps</span>
                      <span className="font-medium">{points.filter(p => p.point_type === 'SwapHelper').length}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">FRAs</span>
                      <span className="font-medium">{points.filter(p => p.point_type === 'FRAHelper').length}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Futures</span>
                      <span className="font-medium">{points.filter(p => p.point_type === 'FutureHelper').length}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Bonds</span>
                      <span className="font-medium">{points.filter(p => p.point_type === 'BondHelper').length}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-fg-muted">OIS</span>
                      <span className="font-medium">{points.filter(p => p.point_type === 'OISHelper' || p.point_type === 'DatedOISHelper').length}</span>
                    </div>
                    {points.length > 0 && (() => {
                      const rates = points
                        .map(p => (p.point as any).rate)
                        .filter((r): r is number => r != null && !isNaN(r));
                      if (rates.length === 0) return null;
                      return (
                        <>
                          <hr className="border-line my-2" />
                          <div className="flex justify-between">
                            <span className="text-fg-muted">Short Rate</span>
                            <span className="font-mono">
                              {(Math.min(...rates) * 100).toFixed(3)}%
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-fg-muted">Long Rate</span>
                            <span className="font-mono">
                              {(Math.max(...rates) * 100).toFixed(3)}%
                            </span>
                          </div>
                        </>
                      );
                    })()}
                  </>
                )}
                {bootstrapResult && !bootstrapResult.error && (
                  <>
                    <hr className="border-line my-2" />
                    <div className="flex justify-between">
                      <span className="text-fg-muted">Grid Points</span>
                      <span className="font-medium">{bootstrapResult.grid_dates.length}</span>
                    </div>
                    {bootstrapResult.pillar_dates && (
                      <div className="flex justify-between">
                        <span className="text-fg-muted">Pillar Dates</span>
                        <span className="font-medium">{bootstrapResult.pillar_dates.length}</span>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
    </>
  );
}

function isBackendCurveId(id: string | undefined): boolean {
  return !!id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}
