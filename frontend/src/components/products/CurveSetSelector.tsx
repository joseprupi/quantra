// CurveSetSelector — select a curve set, then pick a curve by role for pricing
// Replaces the old CurveSelector in bond/swap pricers
import { useState, useEffect } from 'react';
import { CurveSet, Curve, CurveRole } from '../../lib/types';
import { ensureCurveSetsLoaded, getSavedCurveSets, resolveCurveSetRefs } from '../../lib/storage/curveSets';
import { ensureCurvesLoaded, getSavedCurves } from '../../lib/storage/curves';
import { partitionByDate, withDate } from '../../lib/dateCoherence';

interface CurveSetSelectorProps {
  label: string;
  /** Role listed first (curves of other roles follow, so any curve can be used). */
  curveRole: CurveRole | 'dividend';
  curveSetId: string;
  curveId: string;
  onChangeCurveSet: (csId: string, cs?: CurveSet | null) => void;
  onChangeCurve: (curveId: string, curve: Curve | null) => void;
  className?: string;
  /** The pricing As-Of: entries dated after it are listed last, greyed, with the reason (still selectable: the page's pre-flight offers to move the As-Of). */
  asOf?: string;
}

const GREY = 'text-fg-disabled';

export default function CurveSetSelector({
  label, curveRole, curveSetId, curveId,
  onChangeCurveSet, onChangeCurve, className, asOf,
}: CurveSetSelectorProps) {
  const [curveSets, setCurveSets] = useState<CurveSet[]>([]);
  const [standaloneCurves, setStandaloneCurves] = useState<Curve[]>([]);
  const [selectedCs, setSelectedCs] = useState<CurveSet | null>(null);

  // Auto-resolve the selected ids into full objects. Re-runs whenever the
  // parent's ids change — NOT just on mount — because product detail pages
  // load their saved record asynchronously and only then set curveSetId /
  // curveId. The old mount-only effect had already run by that point, so a
  // reloaded product showed its curve as selected while the parent never
  // received the resolved Curve object (observed live: a reloaded saved bond
  // kept its Price button disabled until the curve was re-picked by hand).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Stores are normally preloaded by the app bootstrap; ensure anyway so
      // a cold cache can never make resolution silently miss.
      await Promise.all([ensureCurvesLoaded(), ensureCurveSetsLoaded()]);
      if (cancelled) return;
      const sets = getSavedCurveSets();
      setCurveSets(sets);
      setStandaloneCurves(getSavedCurves());

      if (curveSetId) {
        const cs = sets.find(s => s.id === curveSetId);
        if (cs) {
          setSelectedCs(cs);
          onChangeCurveSet(curveSetId, cs);
          if (curveId) {
            const c = resolveCurveSetRefs(cs).find(ref => ref.curve?.id === curveId)?.curve || null;
            if (c) onChangeCurve(curveId, c);
          }
        }
      } else if (curveId) {
        // Legacy: standalone curve selected
        const c = getSavedCurves().find(c => c.id === curveId);
        if (c) onChangeCurve(curveId, c);
      }
    })();
    return () => {
      cancelled = true;
    };
    // Deliberately keyed on the ids only: the onChange* callbacks are
    // page-inline lambdas (new identity every render) — keying on them
    // would re-run this on every parent render.
  }, [curveSetId, curveId]);

  const handleCurveSetChange = (csId: string) => {
    if (csId === '__standalone__') {
      setSelectedCs(null);
      onChangeCurveSet('', null);
      onChangeCurve('', null);
      return;
    }
    const cs = curveSets.find(s => s.id === csId) || null;
    setSelectedCs(cs);
    onChangeCurveSet(csId, cs);
    // Auto-select first matching curve
    if (cs) {
      const matching = resolveCurveSetRefs(cs)
        .filter(ref => (ref.role as string) === curveRole)
        .map(ref => ref.curve)
        .filter((curve): curve is Curve => curve !== null);
      if (matching.length === 1) {
        onChangeCurve(matching[0].id, matching[0]);
      } else {
        onChangeCurve('', null);
      }
    } else {
      onChangeCurve('', null);
    }
  };

  const handleCurveChange = (cId: string) => {
    if (selectedCs) {
      const c = resolveCurveSetRefs(selectedCs).find(ref => ref.curve?.id === cId)?.curve || null;
      onChangeCurve(cId, c);
    } else {
      // Standalone
      const c = standaloneCurves.find(c => c.id === cId) || null;
      onChangeCurve(cId, c);
    }
  };

  // Curves of the requested role first, then the others: a forecast or a
  // dividend curve saved under another role must still be selectable.
  const byRoleFirst = (curves: Curve[]) => [
    ...curves.filter(c => c.role === curveRole),
    ...curves.filter(c => c.role !== curveRole),
  ];
  const availableCurves = selectedCs
    ? byRoleFirst(
        resolveCurveSetRefs(selectedCs)
          .map(ref => ref.curve)
          .filter((curve): curve is Curve => curve !== null),
      )
    : byRoleFirst(standaloneCurves);

  // Entries dated on or before the As-Of first, the others after them.
  const setChoices = partitionByDate(curveSets, cs => cs.as_of_date, asOf, 'the As-Of');
  const curveChoices = partitionByDate(availableCurves, c => c.reference_date, asOf, 'the As-Of');

  return (
    <div className={className}>
      {label ? <label className="block text-xs text-fg-muted mb-1.5 font-medium">{label}</label> : null}
      <div className="space-y-2">
        {/* Curve Set selector */}
        <select
          value={curveSetId || (selectedCs ? '' : '__standalone__')}
          onChange={e => handleCurveSetChange(e.target.value)}
          className="w-full px-3 py-2 bg-surface-raised border border-line-strong rounded-lg text-sm text-fg focus:outline-none focus:border-accent transition-colors"
        >
          <option value="">Select a curve set...</option>
          {setChoices.usable.map(cs => (
            <option key={cs.id} value={cs.id}>
              {withDate(`${cs.name} (${cs.currency})`, cs.as_of_date)} — {(cs.curve_refs || []).length} references
            </option>
          ))}
          {setChoices.unusable.map(({ item: cs, reason }) => (
            <option key={cs.id} value={cs.id} className={GREY}>
              {withDate(`${cs.name} (${cs.currency})`, cs.as_of_date)} — {(cs.curve_refs || []).length} references ({reason})
            </option>
          ))}
          {standaloneCurves.length > 0 && (
            <option value="__standalone__">— Standalone curves —</option>
          )}
        </select>

        {/* Curve selector within set */}
        {(selectedCs || curveSetId === '') && (
          <select
            value={curveId}
            onChange={e => handleCurveChange(e.target.value)}
            className="w-full px-3 py-2 bg-surface-raised border border-line-strong rounded-lg text-sm text-fg focus:outline-none focus:border-accent transition-colors"
          >
            <option value="">
              {selectedCs
                ? `Select ${curveRole} curve...`
                : 'Select a curve...'
              }
            </option>
            {curveChoices.usable.map(c => (
              <option key={c.id} value={c.id}>
                {withDate(`${c.name} (${c.role})`, c.reference_date)}
              </option>
            ))}
            {curveChoices.unusable.map(({ item: c, reason }) => (
              <option key={c.id} value={c.id} className={GREY}>
                {withDate(`${c.name} (${c.role})`, c.reference_date)} ({reason})
              </option>
            ))}
          </select>
        )}
      </div>
      {curveSets.length === 0 && standaloneCurves.length === 0 && (
        <p className="text-xs text-fg-disabled mt-1">
          No curves available. <a href="/yield-curves" className="text-accent hover:underline">Create a standalone curve</a>
        </p>
      )}
    </div>
  );
}
