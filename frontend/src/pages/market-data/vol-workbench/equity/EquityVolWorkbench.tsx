// Equity vol surfaces from option quotes, as the workbench's one pipeline:
// 1 Input (the quote sheet; the Sheet lab edits it and refits) → 2 Fit
// (forwards, calibrate) → 3 Surface (the shared viewer) → 4 Validate → 5 Save
// (then price). Each step's request id links to its trace. The engine
// computes; this only shows. Licensed quotes stay in this component's memory
// for the session (never stored).
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ensureCurvesLoaded, getSavedCurves, refreshCurves } from '../../../../lib/storage/curves';
import type { Curve } from '../../../../lib/types';
import WorkbenchStepper, { StepSection } from '../pipeline/WorkbenchStepper';
import { stepAnchor, stepFromParam, type StepId, type StepStatus } from '../pipeline/steps';
import CalibratePanel from './CalibratePanel';
import EquitySaveStep from './EquitySaveStep';
import EquitySurfaceStep from './EquitySurfaceStep';
import ForwardsPanel from './ForwardsPanel';
import MarketFields, { EMPTY_MARKET, curveIndices, marketCurveProblems, marketCurves, marketFilter, sheetFilterFields, type MarketState } from './MarketFields';
import QuotesPanel from './QuotesPanel';
import SheetLab from './SheetLab';
import ValidatePanel from './ValidatePanel';
import { listSavedEquitySurfaces, type MarketSelection, type SheetSelection } from './equityVolApi';
import type { CalibrateResponse, FitQuote, ForwardsResponse, OptionQuoteLine, SavedEquitySurface, SheetResponse } from './types';

function EquityVolWorkbench() {
  // Links from the Vol surfaces page: ?vol_surface=<row id> selects that
  // surface in Validate; &step=validate scrolls to it. Read once.
  const [searchParams, setSearchParams] = useSearchParams();
  const [linkedSurface] = useState(() => searchParams.get('vol_surface') ?? undefined);
  const [focusStep] = useState(() => stepFromParam(searchParams.get('step')));
  const focusValidate = focusStep === 'validate';
  const [sheet, setSheet] = useState<{ selection: SheetSelection; data: SheetResponse } | null>(null);
  const [marketState, setMarketState] = useState<MarketState>(EMPTY_MARKET);
  const [forwards, setForwards] = useState<ForwardsResponse | null>(null);
  // The dividend curve saved from this session's Fit forwards (the Forwards step shows it as saved).
  const [savedDividendId, setSavedDividendId] = useState<string | null>(null);
  const [curves, setCurves] = useState<Curve[]>([]);
  const [calibration, setCalibration] = useState<CalibrateResponse | null>(null);
  // The sheet lines the shown calibration ran on (its fitted region in step 3).
  const [calibratedOn, setCalibratedOn] = useState<OptionQuoteLine[] | null>(null);
  // The sheet the shown calibration ran on (recorded in the saved surfaces' provenance).
  const [calibratedSheet, setCalibratedSheet] = useState<{ selection: SheetSelection } | null>(null);
  // Market vols per quote of the last validate fit (they depend on the sheet and the forwards, not the surface).
  const [fitQuotes, setFitQuotes] = useState<FitQuote[] | null>(null);
  const [sessionSaved, setSessionSaved] = useState<Record<string, string>>({});
  const [savedSurfaces, setSavedSurfaces] = useState<SavedEquitySurface[]>([]);
  const [savedError, setSavedError] = useState<string | null>(null);
  const savedRef = useRef<SavedEquitySurface[]>([]);
  savedRef.current = savedSurfaces;
  // A new sheet remounts the lab (its edits belong to the sheet they were made on).
  const [sheetNo, setSheetNo] = useState(0);

  const reloadSaved = useCallback(() => {
    listSavedEquitySurfaces()
      .then((list) => {
        setSavedSurfaces(list);
        setSavedError(null);
      })
      .catch((e) => setSavedError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => reloadSaved(), [reloadSaved]);
  useEffect(() => {
    let cancelled = false;
    void ensureCurvesLoaded().then(() => {
      if (!cancelled) setCurves(marketCurves(getSavedCurves()));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // A new sheet or another discounting curve invalidates what was fitted on the old one.
  const onSheet = (selection: SheetSelection, data: SheetResponse) => {
    setSheet({ selection, data });
    setSheetNo((n) => n + 1);
    setForwards(null);
    setSavedDividendId(null);
    setCalibration(null);
    setFitQuotes(null);
    setMarketState((m) => {
      const next = { ...m, currency: m.currency || 'USD' };
      if (selection.kind === 'entity') {
        // A saved sheet references its curves (preselected; none = empty) and
        // carries the quote filter it needs (e.g. wide NDX-like spreads). A
        // surface opened from the list to validate it (fitted on this sheet)
        // brings the discounting curve it was calibrated on when the sheet has none.
        const linked = linkedSurface ? savedRef.current.find((x) => x.id === linkedSurface) : undefined;
        const linkedProv = linked?.provenance as { input_sheet_id?: string; discounting_curve?: string } | undefined;
        const fromSurface = linkedProv?.input_sheet_id === selection.id && typeof linkedProv?.discounting_curve === 'string' ? linkedProv.discounting_curve : '';
        next.discountingCurveId = selection.discountCurveId ?? fromSurface;
        next.dividendCurveId = selection.dividendCurveId ?? '';
        next.filter = sheetFilterFields(selection.filter);
      }
      return next;
    });
  };
  const onMarket = (next: MarketState) => {
    if (next.discountingCurveId !== marketState.discountingCurveId) {
      setForwards(null);
      setCalibration(null);
      setFitQuotes(null);
      // A dividend curve saved from forwards on the old discounting curve no longer applies.
      if (savedDividendId) {
        if (next.dividendCurveId === savedDividendId) next = { ...next, dividendCurveId: '' };
        setSavedDividendId(null);
      }
    } else if (next.dividendCurveId !== marketState.dividendCurveId) {
      setSavedDividendId(null);
    }
    setMarketState(next);
  };

  const asOf = sheet?.data.as_of_date;
  const problems = useMemo(() => marketCurveProblems(curves, marketState, asOf), [curves, marketState, asOf]);
  const dividendCurveId = marketState.dividendCurveId && !problems.dividend ? marketState.dividendCurveId : null;

  const market = useMemo<(() => Promise<MarketSelection>) | null>(() => {
    // The date guard: a curve dated after the sheet's as-of never reaches the engine.
    if (!sheet || !marketState.discountingCurveId || problems.discount) return null;
    return async () => {
      await ensureCurvesLoaded();
      const all = getSavedCurves();
      const curve = all.find((c) => c.id === marketState.discountingCurveId);
      const problem = marketCurveProblems(all, marketState, sheet.data.as_of_date).discount;
      if (problem) throw new Error(`Discounting curve ${problem}: pick a curve dated on or before the sheet's as-of.`);
      return {
        sheet: sheet.selection,
        currency: marketState.currency || 'USD',
        discountingCurveId: marketState.discountingCurveId,
        indices: await curveIndices(curve),
        filter: marketFilter(marketState),
      };
    };
  }, [sheet, marketState, problems.discount]);

  const priceContext = {
    asOf: sheet?.data.as_of_date,
    spot: sheet?.data.spot.value,
    underlyingId: sheet?.data.sheet.underlying_id,
    discountCurveId: marketState.discountingCurveId || undefined,
  };

  const status: Record<StepId, StepStatus> = {
    input: sheet ? 'done' : 'ready',
    fit: calibration ? 'done' : sheet ? 'ready' : 'waiting',
    surface: calibration ? 'done' : 'waiting',
    validate: fitQuotes ? 'done' : market || savedSurfaces.length > 0 ? 'ready' : 'waiting',
    save: Object.keys(sessionSaved).length > 0 ? 'done' : calibration ? 'ready' : 'waiting',
  };
  const notes: Partial<Record<StepId, string>> = {
    input: sheet ? `${sheet.data.sheet.quotes.length} lines · ${sheet.data.sheet.underlying_id}` : 'load or paste a sheet',
    fit: calibration ? calibration.result.method : forwards ? 'forwards fitted' : sheet ? 'forwards, then calibrate' : 'needs a sheet',
    surface: calibration ? `${calibration.result.expiries.filter((e) => e.usable).length} expiries` : 'needs a calibration',
    validate: fitQuotes ? 'fit checked' : market ? 'ready' : 'needs a sheet and a curve',
    save: Object.keys(sessionSaved).length > 0 ? `${Object.keys(sessionSaved).length} saved` : calibration ? 'ready' : 'needs a calibration',
  };
  const goStep = (id: StepId) => {
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      p.set('step', id);
      return p;
    }, { replace: true });
  };
  useEffect(() => {
    // `&step=<id>` scrolls to that step once (validate scrolls itself once its surface is selected).
    if (focusStep && focusStep !== 'validate') document.getElementById(stepAnchor(focusStep))?.scrollIntoView?.({ block: 'start' });
  }, []);

  return (
    <div className="space-y-4" data-testid="equity-vol-workbench">
      <WorkbenchStepper status={status} notes={notes} testId="eq-steps" onGo={goStep} />
      <div className="p-3 text-xs bg-surface-raised border border-line rounded-xl text-fg-secondary">
        Equity vol surfaces from listed option quotes. Every number is the engine's: forwards from put-call parity,
        a surface fitted by the chosen method, and separate checks of how well it prices the quotes. Licensed quotes are
        kept in this browser tab only and are labelled; reload the page to drop them.
      </div>
      <StepSection id="input">
        <QuotesPanel loaded={sheet} onLoaded={onSheet} />
      </StepSection>
      <StepSection id="fit">
        <ForwardsPanel
          market={market}
          marketFields={
            <MarketFields value={marketState} onChange={onMarket} asOf={asOf} curves={curves} />
          }
          result={forwards}
          onResult={(r) => {
            setForwards(r);
            setFitQuotes(null);
            // A dividend curve saved from the previous forwards is stale; a curve the sheet or the user picked stays.
            if (savedDividendId) {
              setMarketState((m) => (m.dividendCurveId === savedDividendId ? { ...m, dividendCurveId: '' } : m));
              setSavedDividendId(null);
            }
          }}
          savedCurveId={savedDividendId}
          onSavedCurve={(id) => {
            setSavedDividendId(id);
            void refreshCurves().then((all) => {
              setCurves(marketCurves(all));
              setMarketState((m) => ({ ...m, dividendCurveId: id }));
            });
          }}
        />
        <CalibratePanel
          market={market}
          sheetLines={sheet?.data.sheet.quotes.length ?? 0}
          sheetQuotes={sheet?.data.sheet.quotes}
          forwards={forwards}
          result={calibration}
          onResult={(r, ranOn) => {
            setCalibration(r);
            setCalibratedOn(ranOn);
            setCalibratedSheet(sheet ? { selection: sheet.selection } : null);
            setSessionSaved({});
          }}
        />
        {sheet && <SheetLab key={`lab-${sheetNo}`} selection={sheet.selection} data={sheet.data} market={market} />}
      </StepSection>
      <StepSection id="surface">
        <EquitySurfaceStep result={calibration} ranOn={calibratedOn} fitQuotes={fitQuotes} />
      </StepSection>
      <StepSection id="validate">
        {savedError && <div className="text-xs text-error">Saved surfaces: {savedError}</div>}
        <ValidatePanel
          market={market}
          forwards={forwards}
          calibration={calibration}
          savedSurfaces={savedSurfaces}
          reloadSaved={reloadSaved}
          sessionSaved={sessionSaved}
          dividendCurveId={dividendCurveId}
          priceContext={priceContext}
          onFitQuotes={setFitQuotes}
          preselectId={linkedSurface}
          focus={focusValidate}
        />
      </StepSection>
      <StepSection id="save">
        <EquitySaveStep
          result={calibration}
          saved={sessionSaved}
          onSaved={(name, id) => {
            setSessionSaved((s) => ({ ...s, [name]: id }));
            reloadSaved();
          }}
          priceContext={{ ...priceContext, dividendCurveId }}
          sheet={calibratedSheet?.selection ?? null}
        />
      </StepSection>
    </div>
  );
}

// No props: memo keeps the page's own re-renders (sampler state, timers) out
// of the equity workflow and its charts.
export default memo(EquityVolWorkbench);
