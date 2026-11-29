// Sheet lab: edit the loaded quotes and see what the engine makes of them.
// Each run = forwards (put-call parity on the edited sheet) → calibrate (the
// chosen method, on those forwards) → validate (fit + arbitrage; Monte Carlo
// on its button), all on the edited sheet sent inline. Auto mode reruns ≈600
// ms after the last edit when that is cheap; otherwise a Recalibrate button
// with the last timings. Diff of the latest run against a baseline run (the
// first one on the loaded sheet, or one the user pins): parameters, max
// |Δvol| on the returned grid, the edited expiry's smile, quotes that moved
// inside / outside the spread. Surfaces are saved in step 3; the edited
// sheet itself can be saved as a new option sheet (kind `edited`; never a
// licensed one).
// Every number is the engine's; the browser only edits quotes and compares.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { formStyles } from '../../../../components/ui/formStyles';
import { createOptionSheet, type OptionSheetCreateBody } from '../../../../lib/api/optionSheets';
import type { ApiErrorEnvelope } from '../../../../lib/api/types';
import LabGrid from './LabGrid';
import { LocalVolMap } from './ValidationCharts';
import { ExtrapolationToggle, FollowHoverToggle, GridSurface3D, QuotePointsSurface3D, SmileChart, type HighlightLine } from './charts';
import { expiryTimes } from './expiryAxis';
import { useHideExtrapolation } from './extrapolationPref';
import { SELECTED_EXPIRY_COLOR, SELECTED_MONEYNESS_COLOR } from './smileSelection';
import { fittedRegions, surfaceView } from './surfaceRegions';
import { expiryLine, initialSlices, pointToSelection, sliceReducer, strikeLine } from './surfaceSlices';
import { useSurfacePointer } from './useSurfacePointer';
import {
  DEFAULT_BANDS,
  buildCalibrateRequest,
  buildForwardsRequest,
  buildValidateRequest,
  calibrateForwards,
  calibrateSurface,
  validateSurface,
  type MarketSelection,
  type SheetSelection,
} from './equityVolApi';
import { gridSurface } from './mapping';
import {
  LAB_DEBOUNCE_MS,
  PRESET_LABEL,
  activeLines,
  autoAllowed,
  editedCount,
  gridMaxDelta,
  initLab,
  isEdited,
  labReducer,
  labSheet,
  marketPoints,
  modelSmile,
  nearestRow,
  paramChanged,
  paramDiff,
  spreadMoves,
  type LabRow,
  type LabState,
} from './sheetLab';
import { SHEET_KIND_LABEL, sheetKindOf } from './sheetKind';
import type { CalibrateResponse, FitMethod, ForwardsResponse, SheetResponse, SurfaceSaveBody, ValidateResponse } from './types';
import { useDebouncedRun } from './useDebouncedRun';
import { smileBand } from './validationCharts';
import { ErrorBox, LicenceChip, StepCard, VerdictBadge, fmt, useLongCall, volPts } from './ui';
import { ERROR_MARK } from '../theme';

/** The name of the sheet the lab edits, for the saved copy's note. */
export function labOriginName(selection: SheetSelection, data: SheetResponse): string {
  if (selection.kind === 'entity') return selection.name;
  if (selection.kind === 'edited' && selection.originName) return selection.originName;
  return `${selection.kind === 'table' ? 'table' : 'pasted'} sheet ${data.sheet.underlying_id} ${data.as_of_date}`;
}

/** `POST /v1/option-sheets` body for the lab's edited sheet (kind `edited`). */
export function editedSheetBody(params: {
  name: string;
  selection: SheetSelection;
  data: SheetResponse;
  edited: SheetResponse['sheet'];
  edits: number;
}): OptionSheetCreateBody {
  const { name, selection, data, edited, edits } = params;
  const origin = labOriginName(selection, data);
  // source + license are required by the backend; fall back like its own default provenance.
  const provenance: NonNullable<OptionSheetCreateBody['provenance']> = {
    source: data.source.source || `edited from ${origin}`,
    license: data.source.license || 'unknown (user supplied)',
    note: `edited in the Sheet lab from ${origin} (${edits} edit${edits === 1 ? '' : 's'})`,
  };
  const body: OptionSheetCreateBody = {
    name,
    kind: 'edited',
    from_parse: { as_of_date: data.as_of_date, spot: data.spot, sheet: edited, source: data.source, licensed: false },
    provenance,
  };
  if (selection.kind === 'entity' && selection.filter) {
    const { max_relative_spread, min_quotes_per_expiry } = selection.filter;
    body.filter = { max_relative_spread, min_quotes_per_expiry };
  }
  // Same quotes' curves: the edited sheet references the curves its origin references.
  if (selection.kind === 'entity') {
    if (selection.discountCurveId) body.discount_curve_id = selection.discountCurveId;
    if (selection.dividendCurveId) body.dividend_curve_id = selection.dividendCurveId;
  }
  return body;
}

/** Save the lab's edited sheet as a new option sheet. Licensed sheets cannot be saved. */
function SaveEditedSheet({ selection, data, state, edits }: { selection: SheetSelection; data: SheetResponse; state: LabState; edits: number }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [saved, setSaved] = useState<{ id: string; name: string } | null>(null);
  if (data.licensed) {
    return <span className="text-[11px] text-warn" data-testid="lab-save-licensed">licensed quotes: the edited sheet cannot be saved</span>;
  }
  const save = async () => {
    const n = name.trim();
    if (!n) return;
    setBusy(true);
    setError(null);
    const res = await createOptionSheet(editedSheetBody({ name: n, selection, data, edited: labSheet(data.sheet, state), edits }));
    setBusy(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    setSaved({ id: res.data.id, name: res.data.name });
    setOpen(false);
    setName('');
  };
  const start = () => {
    setOpen(true);
    setSaved(null);
    setError(null);
    setName(`${labOriginName(selection, data)} (edited)`);
  };
  return (
    <>
      {!open && (
        <button type="button" className={formStyles.secondaryButton} disabled={edits === 0} onClick={start} data-testid="lab-save-sheet">
          Save as new sheet
        </button>
      )}
      {open && (
        <span className="flex items-center gap-2">
          <input className={`${formStyles.input} w-64`} value={name} onChange={(e) => setName(e.target.value)} aria-label="New sheet name" data-testid="lab-save-sheet-name" />
          <button type="button" className={formStyles.primaryButton} disabled={busy || !name.trim()} onClick={() => void save()} data-testid="lab-save-sheet-confirm">
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className={formStyles.secondaryButton} onClick={() => setOpen(false)}>Cancel</button>
        </span>
      )}
      {saved && (
        <span className="text-[11px] text-fg-secondary" data-testid="lab-saved-sheet">
          saved as <b>{saved.name}</b> ·{' '}
          <Link className="text-accent hover:underline" to={`/vol-workbench?area=equity&sheet=${encodeURIComponent(saved.id)}`}>open</Link>
        </span>
      )}
      {error && <span className="text-[11px] text-error" data-testid="lab-save-sheet-error">{error.code}: {error.error}</span>}
    </>
  );
}

const METHOD_LABEL: Record<FitMethod, string> = {
  Ssvi: 'eSSVI',
  SviPerExpiry: 'SVI per expiry',
  AndreasenHuge: 'Andreasen-Huge',
};

/** The payload a method's run validates: its own slices, the grid for Andreasen-Huge. */
const KIND_FOR_METHOD: Record<FitMethod, SurfaceSaveBody['kind']> = {
  Ssvi: 'SsviVolSpec',
  SviPerExpiry: 'SviVolSpec',
  AndreasenHuge: 'BlackVolSpec',
};

export function pickSurface(save: SurfaceSaveBody[], method: FitMethod): SurfaceSaveBody | undefined {
  return save.find((s) => s.kind === KIND_FOR_METHOD[method]) ?? save[0];
}

export interface LabRun {
  n: number;
  /** Lab version (edits) the run was made on. */
  version: number;
  method: FitMethod;
  lines: number;
  /** The sheet lines this run sent (for the fitted region of the returned grid). */
  sheetQuotes: SheetResponse['sheet']['quotes'];
  editedExpiry: string | null;
  /** Edited / dropped lines in the sheet this run was sent (0 after undo / revert). */
  edits: number;
  forwards: ForwardsResponse;
  calibrate: CalibrateResponse;
  validate: ValidateResponse | null;
  validateError: ApiErrorEnvelope | null;
  /** Monte Carlo validation, on demand. */
  simulation?: ValidateResponse;
  /** Arbitrage check with the scanned local vol grid, on demand. */
  scan?: ValidateResponse;
  timings: { forwards: number; calibrate: number; validate: number | null };
}

type RunOutcome =
  | { ok: true; run: Omit<LabRun, 'n'> }
  | { ok: false; stage: 'forwards' | 'calibrate'; envelope: ApiErrorEnvelope };

const totalMs = (r: LabRun) => r.timings.forwards + r.timings.calibrate + (r.timings.validate ?? 0);

const ms = (v: number | null | undefined) => (v === null || v === undefined ? '—' : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`);

const fmtParams = (p: Record<string, number> | undefined) =>
  p ? Object.entries(p).map(([k, v]) => `${k} ${fmt(v, 4)}`).join(' · ') : '—';

interface SheetLabProps {
  selection: SheetSelection;
  data: SheetResponse;
  /** Discounting curve etc. of step 2 (null until one is picked). */
  market: (() => Promise<MarketSelection>) | null;
}

/** Closed until asked for: an open lab runs the engine on its own (auto mode). */
export default function SheetLab(props: SheetLabProps) {
  const [open, setOpen] = useState(false);
  if (open) return <SheetLabBody {...props} />;
  const kind = sheetKindOf(props.selection, props.data);
  return (
    <StepCard step="1–2" title="Sheet lab" subtitle="Edit quotes (↑/↓ a tick at a time) and watch the engine refit the surface, with a before/after diff. What-if: an edited sheet is saved only when you ask." testId="eq-lab">
      <div className="flex flex-wrap items-center gap-3 text-xs text-fg-secondary">
        <button type="button" className={formStyles.primaryButton} onClick={() => setOpen(true)} data-testid="lab-open">Open the Sheet lab</button>
        <span>on the loaded {SHEET_KIND_LABEL[kind]} sheet ({props.data.sheet.quotes.length.toLocaleString('en-US')} lines)</span>
      </div>
    </StepCard>
  );
}

function SheetLabBody({ selection, data, market }: SheetLabProps) {
  const [state, dispatch] = useReducer(labReducer, data.sheet, initLab);
  const kind = sheetKindOf(selection, data);
  const call = useLongCall();
  const mcCall = useLongCall();
  const scanCall = useLongCall();
  const [method, setMethod] = useState<FitMethod>('Ssvi');
  const [auto, setAuto] = useState(true);
  const [latest, setLatest] = useState<LabRun | null>(null);
  const [baseline, setBaseline] = useState<LabRun | null>(null);
  const runCount = useRef(0);
  const [error, setError] = useState<{ stage: string; envelope?: ApiErrorEnvelope; message?: string } | null>(null);
  const [filterExpiry, setFilterExpiry] = useState('');
  const [kMin, setKMin] = useState('');
  const [kMax, setKMax] = useState('');
  const [editedOnly, setEditedOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  // The 3D surface linked to the smile and the grid: hover previews the nearest expiry's smile, a click
  // locks it (sets the expiry filter, selects + focuses the nearest-strike row); "follow hover" unlocks.
  const [pick, dispatchPick] = useReducer(sliceReducer, null, () => initialSlices(null));
  const [pickedStrike, setPickedStrike] = useState<number | null>(null);
  const [focusRow, setFocusRow] = useState<{ id: number; n: number } | null>(null);

  const expiries = useMemo(() => Array.from(new Set(state.original.map((q) => q.expiry))).sort(), [state.original]);
  const lines = activeLines(state);
  const edits = editedCount(state);
  // The last whole-run time of THIS method (auto only under 3 s).
  const lastTotalMs = latest && latest.method === method ? totalMs(latest) : null;
  const canAuto = autoAllowed(method, lastTotalMs);
  const [hideExtrapolation, setHideExtrapolation] = useHideExtrapolation();
  const autoOn = auto && canAuto;

  const shownRows = useMemo(() => {
    const lo = kMin.trim() === '' ? undefined : Number(kMin);
    const hi = kMax.trim() === '' ? undefined : Number(kMax);
    return state.rows.filter((r: LabRow) =>
      (!filterExpiry || r.line.expiry === filterExpiry) &&
      (lo === undefined || !Number.isFinite(lo) || r.line.strike >= lo) &&
      (hi === undefined || !Number.isFinite(hi) || r.line.strike <= hi) &&
      (!editedOnly || isEdited(state, r)),
    );
  }, [state, filterExpiry, kMin, kMax, editedOnly]);

  // Never two runs in flight: a run asked for while one is running is queued
  // and starts when it ends (on the sheet as it is then: every edit made
  // meanwhile goes into that next run).
  const stateRef = useRef(state);
  stateRef.current = state;
  const inFlight = useRef(false);
  const queued = useRef(false);
  const runRef = useRef<() => Promise<void>>(async () => {});
  const [runningVersion, setRunningVersion] = useState<number | null>(null);

  const run = async () => {
    if (!market) return;
    if (inFlight.current) {
      queued.current = true;
      return;
    }
    inFlight.current = true;
    try {
      await runOnce();
    } finally {
      inFlight.current = false;
    }
    if (queued.current) {
      queued.current = false;
      // The latest render's run (its method, its market).
      void runRef.current();
    }
  };

  const runOnce = async () => {
    if (!market) return;
    const state = stateRef.current;
    setError(null);
    let base: MarketSelection;
    try {
      base = await market();
    } catch (e) {
      setError({ stage: 'market', message: e instanceof Error ? e.message : String(e) });
      return;
    }
    const version = state.version;
    const editedExpiry = state.lastExpiry;
    const runEdits = editedCount(state);
    const edited: SheetResponse = { ...data, sheet: labSheet(data.sheet, state) };
    const sel: MarketSelection = { ...base, sheet: { kind: 'edited', parsed: edited, origin: kind } };
    const runMethod = method;
    let outcome: RunOutcome;
    setRunningVersion(version);
    try {
      outcome = await call.run(async (signal): Promise<RunOutcome> => {
        const t0 = performance.now();
        const fwd = await calibrateForwards(buildForwardsRequest(sel), signal);
        if (!fwd.ok) return { ok: false, stage: 'forwards', envelope: fwd.envelope };
        const t1 = performance.now();
        const cal = await calibrateSurface(buildCalibrateRequest(sel, { method: runMethod, forwards: fwd.data.result.expiries }), signal);
        if (!cal.ok) return { ok: false, stage: 'calibrate', envelope: cal.envelope };
        const t2 = performance.now();
        const entry = pickSurface(cal.data.save, runMethod);
        let validate: ValidateResponse | null = null;
        let validateError: ApiErrorEnvelope | null = null;
        let validateMs: number | null = null;
        if (entry) {
          const spec = fwd.data.result.dividend_curve_spec;
          const val = await validateSurface(
            buildValidateRequest(sel, {
              surface: { kind: 'inline', name: entry.name, volKind: entry.kind, payload: entry.payload },
              dividend: spec ? { kind: 'spec', spec } : { kind: 'none' },
              forwards: fwd.data.result.expiries,
              checks: { fit: true, arbitrage: true, simulation: false },
              bands: DEFAULT_BANDS,
            }),
            signal,
          );
          validateMs = performance.now() - t2;
          if (val.ok) validate = val.data;
          else validateError = val.envelope;
        }
        return {
          ok: true,
          run: {
            version,
            method: runMethod,
            lines: edited.sheet.quotes.length,
            sheetQuotes: edited.sheet.quotes,
            editedExpiry,
            edits: runEdits,
            forwards: fwd.data,
            calibrate: cal.data,
            validate,
            validateError,
            timings: { forwards: t1 - t0, calibrate: t2 - t1, validate: validateMs },
          },
        };
      });
    } catch (e) {
      setError({ stage: 'request', message: e instanceof Error ? e.message : String(e) });
      return;
    } finally {
      setRunningVersion(null);
    }
    if (!outcome.ok) {
      if (outcome.envelope.code !== 'aborted') setError({ stage: outcome.stage, envelope: outcome.envelope });
      return;
    }
    runCount.current += 1;
    const next: LabRun = { ...outcome.run, n: runCount.current };
    setLatest(next);
    // The first run (or a run with another method) is the baseline the diff compares to.
    setBaseline((b) => (b === null || b.method !== next.method ? next : b));
  };
  runRef.current = run;

  useDebouncedRun(state.version, LAB_DEBOUNCE_MS, autoOn && !!market, () => void run());

  // Auto mode: a first run as soon as the market is set, so edits have a baseline to move from.
  useEffect(() => {
    if (autoOn && market && latest === null && !inFlight.current) void runRef.current();
  }, [market, autoOn]);

  /** The local vol scan on demand (`checks.arbitrage_grid`; the response can be ~1 MB). Never in the auto loop. */
  const runScan = async () => {
    if (!market || !latest) return;
    const entry = pickSurface(latest.calibrate.save, latest.method);
    if (!entry) return;
    setError(null);
    try {
      const base = await market();
      const sel: MarketSelection = { ...base, sheet: { kind: 'edited', parsed: { ...data, sheet: labSheet(data.sheet, stateRef.current) }, origin: kind } };
      const spec = latest.forwards.result.dividend_curve_spec;
      const body = buildValidateRequest(sel, {
        surface: { kind: 'inline', name: entry.name, volKind: entry.kind, payload: entry.payload },
        dividend: spec ? { kind: 'spec', spec } : { kind: 'none' },
        forwards: latest.forwards.result.expiries,
        checks: { fit: false, arbitrage: true, simulation: false, arbitrageGrid: true },
        bands: DEFAULT_BANDS,
      });
      const res = await scanCall.run((signal) => validateSurface(body, signal));
      if (!res.ok) {
        if (res.envelope.code !== 'aborted') setError({ stage: 'local vol scan', envelope: res.envelope });
        return;
      }
      const n = latest.n;
      setLatest((l) => (l && l.n === n ? { ...l, scan: res.data } : l));
    } catch (e) {
      setError({ stage: 'local vol scan', message: e instanceof Error ? e.message : String(e) });
    }
  };

  const runMonteCarlo = async () => {
    if (!market || !latest) return;
    const entry = pickSurface(latest.calibrate.save, latest.method);
    if (!entry) return;
    setError(null);
    try {
      const base = await market();
      const edited: SheetResponse = { ...data, sheet: labSheet(data.sheet, stateRef.current) };
      const sel: MarketSelection = { ...base, sheet: { kind: 'edited', parsed: edited, origin: kind } };
      const spec = latest.forwards.result.dividend_curve_spec;
      const body = buildValidateRequest(sel, {
        surface: { kind: 'inline', name: entry.name, volKind: entry.kind, payload: entry.payload },
        dividend: spec ? { kind: 'spec', spec } : { kind: 'none' },
        forwards: latest.forwards.result.expiries,
        checks: { fit: false, arbitrage: false, simulation: true },
        simulation: { paths: 2048, seed: 42, sequence: 'Sobol', steps_per_year: 252 },
        bands: DEFAULT_BANDS,
      });
      const res = await mcCall.run((signal) => validateSurface(body, signal));
      if (!res.ok) {
        if (res.envelope.code !== 'aborted') setError({ stage: 'Monte Carlo', envelope: res.envelope });
        return;
      }
      const n = latest.n;
      setLatest((l) => (l && l.n === n ? { ...l, simulation: res.data } : l));
    } catch (e) {
      setError({ stage: 'Monte Carlo', message: e instanceof Error ? e.message : String(e) });
    }
  };

  const stale = latest !== null && latest.version !== state.version;

  const latestQuotes = latest?.validate?.result.fit?.quotes;
  // Expiries the latest run fitted (the forwards / quote filter can drop the first ones).
  const fittedExpiries = useMemo(() => Array.from(new Set((latestQuotes ?? []).map((q) => q.expiry))).sort(), [latestQuotes]);
  // The smile shown: the filtered expiry, else the last edited one, else the first fitted one.
  const hoverExpiry = !pick.locked ? pick.expiry : null;
  const smileExpiry = hoverExpiry || filterExpiry || state.lastExpiry || fittedExpiries[0] || expiries[0] || '';
  const smileFitted = fittedExpiries.includes(smileExpiry);
  const baseQuotes = baseline?.validate?.result.fit?.quotes;
  const isDiff = latest !== null && baseline !== null && latest.n !== baseline.n;

  const smileSeries = useMemo(() => {
    if (!latestQuotes || !smileExpiry) return null;
    const after = modelSmile(latestQuotes, smileExpiry);
    const before = isDiff ? modelSmile(baseQuotes, smileExpiry) : null;
    const pts = marketPoints(latestQuotes, smileExpiry);
    const sb = smileBand(latestQuotes, smileExpiry);
    const band = sb
      ? { name: 'bid/ask vols (latest run)', runs: sb.runs.map((r) => ({ x: r.strikes, lo: r.bid, hi: r.ask })), color: '#94a3b8', fill: 'rgba(148, 163, 184, 0.25)' }
      : null;
    return {
      band,
      lines: [
        ...(before && before.strikes.length > 0 ? [{ name: `model vol, run ${baseline!.n} (baseline)`, x: before.strikes, y: before.vols, color: '#a3a3a3', dash: 'dash' as const }] : []),
        { name: `model vol, run ${latest!.n}`, x: after.strikes, y: after.vols, color: '#2563eb' },
      ],
      points: [
        { name: 'market mid vol', x: pts.inside.map((q) => q.strike), y: pts.inside.map((q) => q.market_vol), color: '#525252', size: 5 },
        { name: 'outside bid/ask', x: pts.outside.map((q) => q.strike), y: pts.outside.map((q) => q.market_vol), color: ERROR_MARK, symbol: 'x', size: 9 },
      ],
    };
  }, [latestQuotes, baseQuotes, smileExpiry, isDiff, latest, baseline]);

  const surface = useMemo(() => (latest ? gridSurface(latest.calibrate.result) : null), [latest]);
  const regions = useMemo(
    () => (latest ? fittedRegions(latest.calibrate.result.expiries, latest.sheetQuotes, latest.validate?.result.fit?.quotes) : null),
    [latest],
  );
  const surfaceTimes = useMemo(
    () => (surface && latest ? expiryTimes(surface.expiries, latest.calibrate.result.expiries, data.as_of_date) : undefined),
    [surface, latest, data.as_of_date],
  );
  const surfaceRows = useMemo(
    () => (surface ? surfaceView(surface, surfaceTimes ?? expiryTimes(surface.expiries, []), regions) : null),
    [surface, surfaceTimes, regions],
  );
  const hideOnSurface = hideExtrapolation && !!surfaceRows?.hasRegions;
  const surfaceHighlights = useMemo<HighlightLine[]>(() => {
    if (!surfaceRows) return [];
    const out: HighlightLine[] = [];
    const row = expiryLine(surfaceRows, smileExpiry, hideOnSurface);
    if (row) out.push({ name: 'selected expiry', color: SELECTED_EXPIRY_COLOR, ...row });
    const col = strikeLine(surfaceRows, pickedStrike, hideOnSurface);
    if (col) out.push({ name: 'selected strike', color: SELECTED_MONEYNESS_COLOR, ...col });
    return out;
  }, [surfaceRows, smileExpiry, pickedStrike, hideOnSurface]);
  const pickRows = surfaceRows?.rows ?? [];
  const { onHoverPoint, onClickPoint } = useSurfacePointer(
    (p) => dispatchPick({ type: 'hover', ...pointToSelection(pickRows, new Map(), p) }),
    (p) => {
      const { expiry } = pointToSelection(pickRows, new Map(), p);
      if (!expiry) return;
      dispatchPick({ type: 'click', expiry, moneyness: null });
      setFilterExpiry(expiry);
      setPickedStrike(p.strike);
      const row = nearestRow(state.rows, expiry, p.strike);
      if (!row) return;
      // The row must pass the other filters to be shown: clear the ones that would hide it.
      const lo = kMin.trim() === '' ? undefined : Number(kMin);
      const hi = kMax.trim() === '' ? undefined : Number(kMax);
      if ((lo !== undefined && Number.isFinite(lo) && row.line.strike < lo) || (hi !== undefined && Number.isFinite(hi) && row.line.strike > hi)) {
        setKMin('');
        setKMax('');
      }
      if (editedOnly && !isEdited(state, row)) setEditedOnly(false);
      setSelectedId(row.id);
      setFocusRow((f) => ({ id: row.id, n: (f?.n ?? 0) + 1 }));
    },
  );
  const onUnhoverSurface = useCallback(() => {
    // Leaving the surface ends the preview (a locked pick stays).
    dispatchPick({ type: 'clearPreview' });
  }, []);

  const surfacePoints = useMemo(
    () => (latestQuotes ?? []).filter((q) => q.model_vol !== undefined && q.time !== undefined).map((q) => ({ strike: q.strike, time: q.time as number, vol: q.model_vol as number, expiry: q.expiry })),
    [latestQuotes],
  );

  const diff = useMemo(() => {
    if (!isDiff || !latest || !baseline) return null;
    const params = paramDiff(baseline.calibrate.result, latest.calibrate.result);
    return {
      params,
      changed: params.filter(paramChanged),
      grid: gridMaxDelta(baseline.calibrate.result, latest.calibrate.result),
      moves: spreadMoves(baseQuotes, latestQuotes),
    };
  }, [isDiff, latest, baseline, baseQuotes, latestQuotes]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') return;
    if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'TEXTAREA') return;
    e.preventDefault();
    dispatch({ type: e.shiftKey ? 'redo' : 'undo' });
  };

  const fit = latest?.validate?.result.fit;
  const arb = latest?.validate?.result.arbitrage;
  const sim = latest?.simulation?.result.simulation;
  const autoReason = method === 'AndreasenHuge'
    ? 'Andreasen-Huge is slow (minutes on a full sheet): manual only'
    : lastTotalMs === null
      ? 'SVI: run once by hand; auto only when a whole run takes under 3 s'
      : `last run took ${ms(lastTotalMs)} (auto only under 3 s): recalibrate by hand`;
  const thinking = call.running;
  const queuedEdits = thinking && runningVersion !== null && state.version !== runningVersion;
  const inputClass = formStyles.input;
  const labelClass = formStyles.label;

  return (
    <StepCard
      step="1–2"
      title="Sheet lab"
      subtitle="Edit quotes and watch the engine refit: forwards → calibrate → validate (fit + arbitrage) on the edited sheet. Save surfaces in step 5; Save as new sheet keeps the edited quotes."
      requestId={latest?.calibrate.request_id}
      testId="eq-lab"
    >
      <div className="space-y-3" onKeyDown={onKeyDown}>
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary" data-testid="lab-header">
          <LicenceChip licensed={data.licensed} source={data.source.source} license={data.source.license} kind={kind} edited={edits > 0} />
          <span data-testid="lab-kind">sheet: {SHEET_KIND_LABEL[kind]}</span>
          <span><b data-testid="lab-lines">{lines.toLocaleString('en-US')}</b> lines sent</span>
          <span><b data-testid="lab-edited-count">{edits}</b> edited / dropped</span>
          {data.licensed && <span className="text-warn">licensed quotes: the edited sheet goes inline to this deployment's engine, never stored</span>}
        </div>

        <div className="grid grid-cols-2 md:grid-cols-6 gap-3 items-end">
          <div>
            <label className={labelClass}>Method</label>
            <select className={inputClass} value={method} onChange={(e) => setMethod(e.target.value as FitMethod)} data-testid="lab-method">
              <option value="Ssvi">eSSVI</option>
              <option value="SviPerExpiry">SVI per expiry</option>
              <option value="AndreasenHuge">Andreasen-Huge (slow, manual)</option>
            </select>
          </div>
          <label className="flex items-center gap-2 text-xs text-fg-secondary col-span-2" title={canAuto ? `reruns ${LAB_DEBOUNCE_MS} ms after the last edit` : autoReason}>
            <input type="checkbox" checked={autoOn} disabled={!canAuto} onChange={(e) => setAuto(e.target.checked)} data-testid="lab-auto" />
            {canAuto ? `Auto: recalibrate ${LAB_DEBOUNCE_MS} ms after the last edit` : <span data-testid="lab-auto-reason">{autoReason}</span>}
          </label>
          <div className="col-span-3 flex items-center gap-2">
            <button type="button" className={formStyles.primaryButton} onClick={() => void run()} disabled={!market || call.running} data-testid="lab-recalibrate">
              {call.running ? 'Running…' : `Recalibrate (${METHOD_LABEL[method]})`}
            </button>
            {call.running && (
              <>
                <span className="text-xs tabular-nums" role="status" data-testid="lab-thinking">thinking… {(call.elapsedMs / 1000).toFixed(1)} s</span>
                {queuedEdits && <span className="text-[11px] text-warn" data-testid="lab-queued">edits queued for the next run</span>}
                <button type="button" className="text-xs px-2 py-1 border border-line-strong rounded bg-surface-raised" onClick={call.cancel}>Cancel</button>
              </>
            )}
            {latest && (
              <span className="text-[11px] text-fg-muted tabular-nums" data-testid="lab-timings">
                run {latest.n}: forwards {ms(latest.timings.forwards)} · calibrate {ms(latest.timings.calibrate)} · validate {ms(latest.timings.validate)}
              </span>
            )}
          </div>
        </div>
        {!market && <div className="text-xs text-warn" data-testid="lab-needs-curve">Pick a discounting curve in step 2 to run the lab.</div>}
        <ErrorBox envelope={error?.envelope} message={error?.message ?? (error && !error.envelope ? error.stage : null)} />
        {error?.envelope && <div className="text-[11px] text-fg-muted">failed at: {error.stage}</div>}

        <div className="grid grid-cols-1 min-[1100px]:grid-cols-2 gap-3 items-stretch" data-testid="lab-columns">
          <div className="space-y-2">
            <div className="grid grid-cols-4 gap-2 items-end">
              <select className={inputClass} value={filterExpiry} onChange={(e) => { setFilterExpiry(e.target.value); if (e.target.value) dispatchPick({ type: 'setExpiry', expiry: e.target.value }); }} aria-label="Lab expiry" data-testid="lab-expiry">
                <option value="">All expiries</option>
                {expiries.map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
              <input className={inputClass} value={kMin} onChange={(e) => setKMin(e.target.value)} placeholder="strike ≥" aria-label="Lab strike min" />
              <input className={inputClass} value={kMax} onChange={(e) => setKMax(e.target.value)} placeholder="strike ≤" aria-label="Lab strike max" />
              <label className="flex items-center gap-1 text-[11px] text-fg-secondary">
                <input type="checkbox" checked={editedOnly} onChange={(e) => setEditedOnly(e.target.checked)} /> edited only
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="text-fg-muted">expiry {filterExpiry || '(pick one)'}:</span>
              <button type="button" className={formStyles.secondaryButton} disabled={!filterExpiry} onClick={() => dispatch({ type: 'preset', preset: 'shiftExpiry', expiry: filterExpiry })} data-testid="lab-shift-expiry">
                {PRESET_LABEL.shiftExpiry}
              </button>
              <button type="button" className={formStyles.secondaryButton} disabled={!filterExpiry} onClick={() => dispatch({ type: 'preset', preset: 'dropExpiry', expiry: filterExpiry })} data-testid="lab-drop-expiry">
                {PRESET_LABEL.dropExpiry}
              </button>
            </div>
            <LabGrid
              state={state}
              rows={shownRows}
              selectedId={selectedId}
              onSelect={setSelectedId}
              onCell={(id, field, value) => dispatch({ type: 'setCell', id, field, value })}
              onNudge={(id, field, ticks) => dispatch({ type: 'nudge', id, field, ticks })}
              onRowPreset={(id, preset) => dispatch({ type: 'preset', preset, id })}
              focusRow={focusRow}
            />
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <button type="button" className={formStyles.secondaryButton} disabled={state.undo.length === 0} onClick={() => dispatch({ type: 'undo' })} data-testid="lab-undo">Undo</button>
              <button type="button" className={formStyles.secondaryButton} disabled={state.redo.length === 0} onClick={() => dispatch({ type: 'redo' })} data-testid="lab-redo">Redo</button>
              <button type="button" className={formStyles.secondaryButton} disabled={edits === 0} onClick={() => dispatch({ type: 'reset' })} data-testid="lab-reset">Revert all</button>
              <SaveEditedSheet selection={selection} data={data} state={state} edits={edits} />
              <span className="text-[11px] text-fg-disabled">in a cell: ↑/↓ one tick (Shift ×10) · Enter / Shift+Enter next / previous row · Ctrl+Z outside a cell</span>
            </div>
            {state.undo.length > 0 && (
              <details className="text-[11px]" data-testid="lab-undo-list">
                <summary className="cursor-pointer text-fg-secondary">Edits ({state.undo.length})</summary>
                <ol className="list-decimal ml-5 mt-1 space-y-0.5 text-fg-secondary max-h-40 overflow-y-auto">
                  {state.undo.map((e, i) => <li key={i}>{e.label} <span className="text-fg-disabled">({e.patches.length} line{e.patches.length === 1 ? '' : 's'})</span></li>)}
                </ol>
              </details>
            )}
          </div>

          <div className="space-y-2">
            {!latest && <div className="text-xs text-fg-disabled p-3 border border-dashed rounded-lg" data-testid="lab-no-run">Recalibrate to see the engine's smiles, surface and checks for this sheet.</div>}
            {latest && (
              <>
                <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="lab-summary">
                  <span className="text-fg-secondary">run {latest.n} · {METHOD_LABEL[latest.method]} · {SHEET_KIND_LABEL[kind]}{latest.edits > 0 ? ' · edited' : ''}</span>
                  {stale && <span className="px-2 py-0.5 rounded bg-warn-tint border border-warn-line text-warn" data-testid="lab-stale">edits since this run</span>}
                  {thinking && (
                    <span className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-info-tint border border-info-line text-info">
                      <span className="inline-block w-3 h-3 border-2 border-current border-t-transparent rounded-full animate-spin" />
                      refitting · last run {ms(totalMs(latest))}
                    </span>
                  )}
                  {fit && <span className="tabular-nums">fit {fit.inside ?? '—'}/{fit.count ?? '—'} inside · rms {volPts(fit.rms_vol_error)}</span>}
                </div>
                {latest.validateError && <ErrorBox envelope={latest.validateError} />}
                <VerdictBadge verdict={fit?.verdict} testId="lab-verdict-fit" />
                <VerdictBadge verdict={arb?.verdict} testId="lab-verdict-arbitrage" />
                <div className="flex items-center gap-2">
                  <button type="button" className={formStyles.secondaryButton} disabled={mcCall.running || call.running} onClick={() => void runMonteCarlo()} data-testid="lab-run-mc">
                    {mcCall.running ? `Monte Carlo… ${(mcCall.elapsedMs / 1000).toFixed(1)} s` : 'Monte Carlo check (2,048 paths)'}
                  </button>
                  {sim && <VerdictBadge verdict={sim.verdict} testId="lab-verdict-simulation" />}
                </div>
                <div className="relative" data-testid="lab-charts" data-thinking={thinking ? 'yes' : 'no'}>
                  {thinking && (
                    <div className="absolute inset-0 z-50 flex items-start justify-center pt-24 pointer-events-none">
                      <span className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-surface-raised/90 border border-line shadow text-xs text-fg-secondary">
                        <span className="inline-block w-3 h-3 border-2 border-[#2563eb] border-t-transparent rounded-full animate-spin" />
                        thinking… {(call.elapsedMs / 1000).toFixed(1)} s{latest ? ` (last run ${ms(totalMs(latest))})` : ''}
                      </span>
                    </div>
                  )}
                  <div className={`space-y-2 transition-opacity ${thinking ? 'opacity-40' : ''}`}>
                {smileSeries && (
                  <div className="space-y-1">
                    <div className="text-[11px] text-fg-muted">
                      smile at <b>{smileExpiry}</b>{state.lastExpiry === smileExpiry ? ' (last edited expiry)' : ''} · {SHEET_KIND_LABEL[kind]} sheet{isDiff ? ` · dashed = run ${baseline!.n} (baseline)` : ''}
                    </div>
                    {!smileFitted && (
                      <div className="text-[11px] text-warn" data-testid="lab-smile-not-fitted">
                        {smileExpiry} is not in this run's fit (no usable forward or no quote left after the quote filter); pick another expiry.
                      </div>
                    )}
                    <SmileChart
                      title={`${smileExpiry} · ${SHEET_KIND_LABEL[kind]}`}
                      lines={smileSeries.lines}
                      points={smileSeries.points}
                      band={smileSeries.band}
                      uirevision={`lab|${smileExpiry}`}
                    />
                  </div>
                )}
                {surface && (
                  <div className="flex flex-wrap items-center gap-3" data-testid="lab-surface-controls" data-locked={pick.locked ? 'yes' : 'no'} data-picked-expiry={pick.expiry ?? ''}>
                    <FollowHoverToggle following={!pick.locked} onChange={(follow) => dispatchPick({ type: 'follow', follow })} title="Hovering the 3D surface previews the smile of the nearest expiry; a click locks it, filters the grid to that expiry and selects the nearest strike." testId="lab-follow-hover" />
                    <ExtrapolationToggle hidden={hideExtrapolation} onChange={setHideExtrapolation} disabled={!regions?.known} testId="lab-hide-extrapolation" />
                    <span className="text-[11px] text-fg-disabled">{pick.locked ? 'locked (tick follow hover to preview again)' : 'hover the surface to preview a smile, click to pick the grid row'}</span>
                  </div>
                )}
                {surface
                  ? (
                    <GridSurface3D
                      strikes={surface.strikes}
                      expiryLabels={surface.expiries}
                      z={surface.z}
                      times={surfaceTimes}
                      regions={regions}
                      hideExtrapolation={hideExtrapolation}
                      uirevision="lab-surface"
                      height={360}
                      highlights={surfaceHighlights}
                      onHoverPoint={onHoverPoint}
                      onClickPoint={onClickPoint}
                      onUnhoverPoint={onUnhoverSurface}
                    />
                  )
                  : surfacePoints.length > 0 && <QuotePointsSurface3D points={surfacePoints} height={360} />}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button type="button" className={formStyles.secondaryButton} disabled={scanCall.running || call.running} onClick={() => void runScan()} data-testid="lab-scan-grid">
                    {scanCall.running ? `Scanning… ${(scanCall.elapsedMs / 1000).toFixed(1)} s` : 'Scan local vol grid (large response)'}
                  </button>
                  {latest.scan && <VerdictBadge verdict={latest.scan.result.arbitrage?.verdict} testId="lab-verdict-scan" />}
                </div>
                {latest.scan && <LocalVolMap rows={latest.scan.result.arbitrage?.local_vol_grid?.rows} check={latest.scan.result.arbitrage?.local_vol_check} />}
              </>
            )}
          </div>
        </div>

        {latest && baseline && (
          <div className="border border-line rounded-lg p-3 space-y-2 text-xs" data-testid="lab-diff">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">Diff</span>
              {isDiff
                ? <span className="text-fg-secondary">run {baseline.n} (baseline) → run {latest.n} · {SHEET_KIND_LABEL[kind]} sheet</span>
                : <span className="text-fg-disabled">baseline = this run; edit and recalibrate to compare</span>}
              {isDiff && (
                <button type="button" className="text-[11px] underline text-fg-muted" onClick={() => setBaseline(latest)} data-testid="lab-pin-baseline">
                  make run {latest.n} the baseline
                </button>
              )}
            </div>
            {diff && (
              <>
                <div data-testid="lab-diff-grid">
                  max |Δvol| on the returned grid:{' '}
                  {'reason' in diff.grid
                    ? <span className="text-fg-disabled">{diff.grid.reason}</span>
                    : <b>{volPts(diff.grid.maxAbs)}</b>}
                  {!('reason' in diff.grid) && <span className="text-fg-muted"> at {diff.grid.expiry}, K {fmt(diff.grid.strike, 2)} ({volPts(diff.grid.before)} → {volPts(diff.grid.after)})</span>}
                </div>
                <div data-testid="lab-diff-moves">
                  <span className="px-1.5 rounded border bg-error-tint border-error-line text-error">{diff.moves.movedOut.length} moved outside the bid/ask</span>
                  {' '}
                  <span className="px-1.5 rounded border bg-ok-tint border-ok-line text-ok">{diff.moves.movedIn.length} moved inside</span>
                  {(diff.moves.onlyBefore > 0 || diff.moves.onlyAfter > 0) && <span className="text-fg-muted"> · {diff.moves.onlyBefore} quotes only in the baseline, {diff.moves.onlyAfter} only in the latest</span>}
                </div>
                {(diff.moves.movedOut.length > 0 || diff.moves.movedIn.length > 0) && (
                  <div className="max-h-40 overflow-y-auto border border-line-subtle rounded">
                    <table className="w-full tabular-nums text-[11px]">
                      <tbody>
                        {[...diff.moves.movedOut, ...diff.moves.movedIn].slice(0, 200).map((m) => (
                          <tr key={m.key} className={m.direction === 'out' ? 'bg-error-tint text-error' : 'bg-ok-tint text-ok'}>
                            <td className="px-2">{m.direction === 'out' ? 'out' : 'in'}</td>
                            <td className="px-2">{m.expiry}</td>
                            <td className="px-2">K {fmt(m.strike, 2)}</td>
                            <td className="px-2">{m.optionType}</td>
                            <td className="px-2">vol error {volPts(m.before?.vol_error)} → {volPts(m.after?.vol_error)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <details data-testid="lab-diff-params" open={diff.changed.length > 0 && diff.changed.length <= 12}>
                  <summary className="cursor-pointer">
                    parameters: {diff.params.length === 0 ? 'none (grid method)' : `${diff.changed.length} of ${diff.params.length} slices changed`}
                  </summary>
                  {diff.changed.length > 0 && (
                    <table className="w-full tabular-nums text-[11px] mt-1">
                      <thead className="text-fg-muted"><tr><th className="text-left px-2">Expiry</th><th className="text-left px-2">before</th><th className="text-left px-2">after</th><th className="text-left px-2">max |Δ|</th></tr></thead>
                      <tbody>
                        {diff.changed.map((p) => (
                          <tr key={p.expiry} className="border-t border-line-subtle">
                            <td className="px-2">{p.expiry}</td>
                            <td className="px-2">{fmtParams(p.before)}</td>
                            <td className="px-2">{fmtParams(p.after)}</td>
                            <td className="px-2">{p.maxAbsChange === null ? 'slice added / removed' : fmt(p.maxAbsChange, 5)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </details>
              </>
            )}
          </div>
        )}
      </div>
    </StepCard>
  );
}
