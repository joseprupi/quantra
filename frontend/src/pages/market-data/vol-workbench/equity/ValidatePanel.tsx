// Step 4: validate a surface (POST /v1/validate-vol-surface) — any saved
// equity surface or the one just fitted (unsaved, sent inline). Fit and
// arbitrage by default; Monte Carlo repricing on a button. Shows the engine's
// verdicts, the fit by moneyness band x maturity bucket (test 1), the misses
// on the smiles, the arbitrage findings listed and marked on the surface
// (test 2), and the Monte Carlo table (test 3). Charts above the tables
// (ValidationCharts.tsx): residual map, fit heatmap, at-the-money error,
// Monte Carlo against the quotes, and the local vol scan when returned. Only
// the latest response is kept (they can be several MB).
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { formStyles } from '../../../../components/ui/formStyles';
import type { ApiErrorEnvelope } from '../../../../lib/api/types';
import { ensureCurvesLoaded, getSavedCurves, refreshCurves } from '../../../../lib/storage/curves';
import type { Curve } from '../../../../lib/types';
import { QuotePointsSurface3D, SmileChart, type Marker3D } from './charts';
import { AtmErrorChart, FitHeatmaps, LocalVolMap, McErrorChart, ResidualMap } from './ValidationCharts';
import { clampFor, smileBand } from './validationCharts';
import { savedSurfaceLabel, surfaceMismatch } from './surfaceChoice';
import {
  DEFAULT_BANDS,
  buildValidateRequest,
  equityOptionPriceLink,
  validateSurface,
  type DividendSelection,
  type MarketSelection,
  type SurfaceUnderTest,
} from './equityVolApi';
import {
  arbitragePoints,
  fitMisses,
  pivotBands,
  simulationMisses,
  validationSmiles,
  type BandTable,
} from './mapping';
import type {
  CalibrateResponse,
  FitQuote,
  ForwardsResponse,
  SavedEquitySurface,
  SimulationQuote,
  ValidateResponse,
} from './types';
import { ButtonRow, CheckRow, ErrorBox, FIELD_GRID, Field, RunButton, StepCard, VerdictBadge, VirtualTable, fmt, useLongCall, volPts, type Column } from './ui';
import { ERROR_MARK, WARN_MARK } from '../theme';
import ResidualSummary, { PTS_UNIT } from '../pipeline/ResidualSummary';
import { fitResidualNodes } from '../pipeline/residuals';

const NO_SURFACE = 'Choose a surface, or calibrate one in step 2';

const parseEdges = (s: string): number[] => s.split(/[\s,;]+/).filter(Boolean).map(Number);

function BandGrid({ table, mode, testId }: { table: BandTable; mode: 'fit' | 'mc'; testId: string }) {
  if (table.rows.length === 0) return <div className="text-xs text-fg-disabled">No band table.</div>;
  return (
    <div className="overflow-x-auto border border-line rounded-lg">
      <table className="text-xs tabular-nums w-full" data-testid={testId}>
        <thead className="bg-surface text-fg-secondary">
          <tr>
            <th className="px-2 py-1.5 text-left font-medium">T \ K/F</th>
            {table.columns.map((c) => <th key={c.key} className="px-2 py-1.5 text-left font-medium">{c.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((r) => (
            <tr key={r.key} className="border-t border-line-subtle">
              <td className="px-2 py-1 font-medium text-fg-secondary">{r.label}</td>
              {table.columns.map((c) => {
                const cell = r.cells[c.key];
                if (!cell) return <td key={c.key} className="px-2 py-1 text-fg-disabled">·</td>;
                // Fit cells are toned by the share inside the bid/ask; the
                // Monte Carlo band rows carry `inside` (strictly inside, not
                // the noise test of the verdict), so they stay neutral.
                const ok = cell.inside;
                const all = ok === cell.count;
                const tone = mode === 'mc'
                  ? ''
                  : all ? 'bg-ok-tint text-ok' : (ok ?? 0) === 0 ? 'bg-error-tint text-error' : 'bg-warn-tint text-warn';
                return (
                  <td key={c.key} className={`px-2 py-1 ${tone}`} title={`max |vol error| ${volPts(cell.max_abs_vol_error)}`}>
                    {ok ?? '—'}/{cell.count} in · rms {volPts(cell.rms_vol_error)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const FIT_MISS_COLUMNS: Column<FitQuote>[] = [
  { key: 'e', label: 'Expiry', render: (q) => q.expiry },
  { key: 'k', label: 'Strike', render: (q) => fmt(q.strike, 2) },
  { key: 'm', label: 'K/F', render: (q) => fmt(q.moneyness, 3) },
  { key: 't', label: 'Type', render: (q) => q.option_type ?? '' },
  { key: 'b', label: 'Bid', render: (q) => fmt(q.bid, 4) },
  { key: 'a', label: 'Ask', render: (q) => fmt(q.ask, 4) },
  { key: 'mp', label: 'Model price', render: (q) => fmt(q.model_price, 4) },
  { key: 'mv', label: 'Market vol', render: (q) => volPts(q.market_vol) },
  { key: 'v', label: 'Model vol', render: (q) => volPts(q.model_vol) },
  { key: 've', label: 'Vol error', render: (q) => volPts(q.vol_error) },
];

const MC_MISS_COLUMNS: Column<SimulationQuote>[] = [
  { key: 'e', label: 'Expiry', render: (q) => q.expiry },
  { key: 'k', label: 'Strike', render: (q) => fmt(q.strike, 2) },
  { key: 't', label: 'Type', render: (q) => q.option_type ?? '' },
  { key: 'b', label: 'Bid', render: (q) => fmt(q.bid, 4) },
  { key: 'a', label: 'Ask', render: (q) => fmt(q.ask, 4) },
  { key: 'mc', label: 'MC price', render: (q) => fmt(q.mc_price, 4) },
  { key: 'se', label: 'SE', render: (q) => fmt(q.standard_error, 4) },
  { key: 'mv', label: 'MC vol', render: (q) => volPts(q.mc_vol) },
  { key: 've', label: 'Vol error', render: (q) => volPts(q.vol_error) },
];

export default function ValidatePanel({
  market,
  forwards,
  calibration,
  savedSurfaces,
  reloadSaved,
  sessionSaved,
  dividendCurveId,
  priceContext,
  onFitQuotes,
  preselectId,
  focus,
}: {
  market: (() => Promise<MarketSelection>) | null;
  forwards: ForwardsResponse | null;
  calibration: CalibrateResponse | null;
  savedSurfaces: SavedEquitySurface[];
  reloadSaved: () => void;
  /** `save[]` entry name → saved id (this session). */
  sessionSaved: Record<string, string>;
  dividendCurveId: string | null;
  priceContext: { asOf?: string; spot?: number; underlyingId?: string; discountCurveId?: string };
  /** The fit's quotes (market vols per quote) of the last validate, for the Calibrate term structure. */
  onFitQuotes?: (quotes: FitQuote[] | null) => void;
  /** Saved surface (row id) to select first, from a link (`?vol_surface=`). */
  preselectId?: string;
  /** Scroll this step into view once the preselected surface is selected (`?step=validate`). */
  focus?: boolean;
}) {
  const call = useLongCall();
  const [surfaceKey, setSurfaceKey] = useState('');
  const [dividendKey, setDividendKey] = useState('implied');
  const [useForwards, setUseForwards] = useState(true);
  const [fit, setFit] = useState(true);
  const [arbitrage, setArbitrage] = useState(true);
  const [scanGrid, setScanGrid] = useState(false);
  const [moneyEdges, setMoneyEdges] = useState(DEFAULT_BANDS.moneyness.join(', '));
  const [timeEdges, setTimeEdges] = useState(DEFAULT_BANDS.maturities.join(', '));
  const [paths, setPaths] = useState('2048');
  const [seed, setSeed] = useState('42');
  const [stepsPerYear, setStepsPerYear] = useState('252');
  const [sequence, setSequence] = useState<'Sobol' | 'PseudoRandom'>('Sobol');
  const [result, setResult] = useState<ValidateResponse | null>(null);
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [smileIdx, setSmileIdx] = useState(0);
  const [curves, setCurves] = useState<Curve[]>([]);
  const [markMisses, setMarkMisses] = useState(true);

  useEffect(() => {
    // A dividend curve saved in step 2 must be in the options before it is
    // selected: re-read the curves from the backend when it changes.
    let cancelled = false;
    void (dividendCurveId ? refreshCurves() : ensureCurvesLoaded()).then(() => {
      if (cancelled) return;
      setCurves(getSavedCurves());
      if (dividendCurveId) setDividendKey(`saved:${dividendCurveId}`);
    });
    return () => {
      cancelled = true;
    };
  }, [dividendCurveId]);

  // Options: this session's unsaved payloads first, then every saved equity surface.
  const inlineOptions = useMemo(
    () => (calibration?.save ?? [])
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => !sessionSaved[s.name])
      .map(({ s, i }) => ({ key: `inline:${i}`, label: `${s.name} (unsaved, this session)`, entry: s })),
    [calibration, sessionSaved],
  );

  const preselected = useRef(false);
  const sectionRef = useRef<HTMLDivElement>(null);
  // Selection rules, each applied once per event so a manual choice made after
  // it is kept: a link names a surface on open; a new calibration selects the
  // surface just fitted; a save in this session selects the saved surface. No
  // arbitrary saved surface is picked on open.
  useEffect(() => {
    if (preselectId && !preselected.current && savedSurfaces.some((s) => s.id === preselectId)) {
      preselected.current = true;
      setSurfaceKey(`saved:${preselectId}`);
      if (focus) sectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }, [preselectId, savedSurfaces, focus]);

  const appliedCalibration = useRef<CalibrateResponse | null>(null);
  useEffect(() => {
    if (calibration === appliedCalibration.current) return;
    appliedCalibration.current = calibration;
    if (!calibration) {
      // A new sheet or curve dropped the fit: its unsaved payloads are gone.
      setSurfaceKey((k) => (k.startsWith('inline:') ? '' : k));
      return;
    }
    const first = calibration.save.findIndex((s) => !sessionSaved[s.name]);
    if (first >= 0) setSurfaceKey(`inline:${first}`);
  }, [calibration, sessionSaved]);

  const appliedSave = useRef<string | undefined>(undefined);
  useEffect(() => {
    const lastSaved = Object.values(sessionSaved).pop();
    if (!lastSaved || lastSaved === appliedSave.current) return;
    if (!savedSurfaces.some((s) => s.id === lastSaved)) return; // wait for the reload
    appliedSave.current = lastSaved;
    setSurfaceKey(`saved:${lastSaved}`);
  }, [sessionSaved, savedSurfaces]);

  const surfaceUnderTest = (): SurfaceUnderTest => {
    if (surfaceKey.startsWith('saved:')) {
      const id = surfaceKey.slice(6);
      return { kind: 'saved', id, name: savedSurfaces.find((s) => s.id === id)?.name ?? id };
    }
    if (surfaceKey.startsWith('inline:')) {
      const entry = calibration?.save[Number(surfaceKey.slice(7))];
      if (entry) return { kind: 'inline', name: entry.name, volKind: entry.kind, payload: entry.payload };
    }
    throw new Error('Pick the surface to validate.');
  };

  const dividend = (): DividendSelection => {
    if (dividendKey === 'implied') {
      const spec = forwards?.result.dividend_curve_spec;
      if (!spec) throw new Error('No implied dividend curve yet: run Forwards or pick a saved curve.');
      return { kind: 'spec', spec };
    }
    if (dividendKey.startsWith('saved:')) return { kind: 'saved', curveId: dividendKey.slice(6) };
    return { kind: 'none' };
  };

  const run = async (simulation: boolean) => {
    if (!market) return;
    setError(null);
    setMessage(null);
    try {
      const body = buildValidateRequest(await market(), {
        surface: surfaceUnderTest(),
        dividend: dividend(),
        forwards: useForwards && forwards ? forwards.result.expiries : undefined,
        checks: { fit, arbitrage, simulation, arbitrageGrid: arbitrage && scanGrid },
        simulation: simulation
          ? { paths: Number(paths), seed: Number(seed), sequence, steps_per_year: stepsPerYear.trim() === '' ? undefined : Number(stepsPerYear) }
          : undefined,
        bands: { moneyness: parseEdges(moneyEdges), maturities: parseEdges(timeEdges) },
      });
      setResult(null); // drop the previous (large) response before the next arrives
      const res = await call.run((signal) => validateSurface(body, signal));
      if (!res.ok) {
        setError(res.envelope);
        return;
      }
      setSmileIdx(0);
      setResult(res.data);
      onFitQuotes?.(res.data.result?.fit?.quotes ?? null);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  const v = result?.result;
  const fitTable = useMemo(() => pivotBands(v?.fit?.bands), [v]);
  const mcTable = useMemo(() => pivotBands(v?.simulation?.bands), [v]);
  const smiles = useMemo(() => validationSmiles(v?.fit?.quotes, v?.simulation?.quotes), [v]);
  const misses = useMemo(() => fitMisses(v?.fit?.quotes), [v]);
  // The residual summary shared with swaption surfaces (model − market vol per quote).
  const residualNodes = useMemo(() => fitResidualNodes(v?.fit?.quotes, v?.inputs_echo?.moneyness_edges ?? parseEdges(moneyEdges)), [v]);
  const mcMisses = useMemo(() => simulationMisses(v?.simulation?.quotes), [v]);
  const arbPoints = useMemo(() => arbitragePoints(v?.arbitrage), [v]);
  const surfacePoints = useMemo(
    () => (v?.fit?.quotes ?? [])
      .filter((q) => q.model_vol !== undefined && q.time !== undefined)
      .map((q) => ({ strike: q.strike, time: q.time as number, vol: q.model_vol as number, expiry: q.expiry })),
    [v],
  );
  const markers = useMemo<Marker3D[]>(() => {
    const out: Marker3D[] = (markMisses ? misses : [])
      .filter((q) => q.time !== undefined && q.model_vol !== undefined)
      .map((q) => ({ x: q.strike, y: q.time as number, z: q.model_vol as number, text: `outside bid/ask: ${q.expiry} K ${q.strike}, vol error ${volPts(q.vol_error)}`, color: ERROR_MARK }));
    const floor = surfacePoints.length > 0 ? Math.min(...surfacePoints.map((p) => p.vol)) : 0;
    for (const p of arbPoints) {
      if (p.strike !== undefined && p.time !== undefined) {
        out.push({ x: p.strike, y: p.time, z: floor, text: `arbitrage: ${p.text}`, color: '#111827' });
      }
    }
    return out;
  }, [misses, arbPoints, surfacePoints, markMisses]);
  const smile = smiles[Math.min(smileIdx, Math.max(0, smiles.length - 1))];
  // Step-2 engine fields: drawn only when the response carries them.
  const band = useMemo(() => (smile ? smileBand(v?.fit?.quotes, smile.expiry) : null), [v, smile]);
  const clamp = useMemo(() => (smile ? clampFor(v?.arbitrage?.clamp_edges, smile.expiry) : null), [v, smile]);
  const maturityEdges = v?.inputs_echo?.maturity_edges;
  // The smile chart's series, memoised on the response and the expiry: a
  // re-render of the panel must hand plotly the same objects, or it redraws
  // and drops the user's zoom.
  const smileSeries = useMemo(() => {
    if (!smile) return null;
    const inside = smile.points.filter((p) => p.inside);
    const outside = smile.points.filter((p) => !p.inside);
    const mc = smile.points.filter((p) => p.mcVol !== undefined);
    return {
      band: band ? { name: 'bid/ask vols', runs: band.runs.map((r) => ({ x: r.strikes, lo: r.bid, hi: r.ask })), color: '#94a3b8', fill: 'rgba(148, 163, 184, 0.25)' } : null,
      vlines: clamp ? [
        ...(clamp.min !== undefined ? [{ x: clamp.min, label: 'fitted region', color: WARN_MARK, side: 'right' as const }] : []),
        ...(clamp.max !== undefined ? [{ x: clamp.max, label: 'fitted region', color: WARN_MARK, side: 'left' as const }] : []),
      ] : [],
      lines: [{ name: 'surface (model vol)', x: smile.points.map((p) => p.strike), y: smile.points.map((p) => p.modelVol), color: '#2563eb' }],
      points: [
        { name: 'market mid vol', x: inside.map((p) => p.strike), y: inside.map((p) => p.marketVol), color: '#525252', size: 5 },
        { name: 'outside bid/ask', x: outside.map((p) => p.strike), y: outside.map((p) => p.marketVol), color: ERROR_MARK, symbol: 'x', size: 9 },
        ...(mc.length > 0
          ? [{
            name: 'Monte Carlo vol',
            x: mc.map((p) => p.strike),
            y: mc.map((p) => p.mcVol),
            color: '#7c3aed',
            symbol: 'circle-open',
            size: 7,
            text: mc.map((p) => (p.withinNoise === false ? 'outside the MC noise' : 'within the MC noise')),
          }]
          : []),
      ],
    };
  }, [smile, band, clamp]);
  const savedId = surfaceKey.startsWith('saved:') ? surfaceKey.slice(6) : null;

  const inputClass = formStyles.input;

  const selectedSaved = savedId ? savedSurfaces.find((s) => s.id === savedId) : undefined;
  const mismatch = surfaceMismatch(selectedSaved, { asOf: priceContext.asOf, underlyingId: priceContext.underlyingId });
  const disabledReason = !surfaceKey
    ? NO_SURFACE
    : !market
      ? 'Load a sheet in step 1 and pick a discounting curve first.'
      : null;

  const linked = preselectId ? savedSurfaces.find((s) => s.id === preselectId) : undefined;
  const linkedProv = linked?.provenance ?? {};

  return (
    <div ref={sectionRef} id="validate" className="scroll-mt-4">
    <StepCard
      step={4}
      title="Validate"
      subtitle="Test any saved equity surface against the quotes: fit inside the bid/ask, arbitrage (local vol readable the way a note reads it), Monte Carlo repricing."
      requestId={result?.request_id}
      testId="eq-validate"
    >
      {linked && savedId === linked.id && !market && (
        <div className="p-2 text-xs rounded-lg border border-info-line bg-info-tint text-info" data-testid="eq-validate-preselected">
          “{linked.name}” is selected. Validate checks it against option quotes: load the sheet it was fitted on in step 1
          {linkedProv.underlying_id ? ` (underlying ${String(linkedProv.underlying_id)}` : ''}
          {linkedProv.as_of_date ? `${linkedProv.underlying_id ? ', ' : ' ('}as of ${String(linkedProv.as_of_date)}` : ''}
          {linkedProv.underlying_id || linkedProv.as_of_date ? ')' : ''} and pick a discounting curve in step 2, then run Validate.
        </div>
      )}
      <div className={FIELD_GRID} data-testid="eq-validate-fields">
        <Field label="Surface" span={2}>
          <select className={inputClass} value={surfaceKey} onChange={(e) => setSurfaceKey(e.target.value)} data-testid="eq-validate-surface">
            <option value="">{NO_SURFACE}</option>
            {inlineOptions.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            {savedSurfaces.map((s) => <option key={s.id} value={`saved:${s.id}`}>{savedSurfaceLabel(s)}</option>)}
          </select>
          {mismatch && <div className="text-[11px] text-warn mt-1" data-testid="eq-validate-surface-mismatch">{mismatch}</div>}
          <button type="button" className="text-[11px] underline text-fg-muted mt-1" onClick={reloadSaved}>reload saved surfaces</button>
        </Field>
        <Field label="Dividend curve of the underlying" span={2}>
          <select className={inputClass} value={dividendKey} onChange={(e) => setDividendKey(e.target.value)} data-testid="eq-validate-dividend">
            <option value="implied" disabled={!forwards?.result.dividend_curve_spec}>Implied (step 2, this session)</option>
            {curves.map((c) => <option key={c.id} value={`saved:${c.id}`}>{c.name}</option>)}
            <option value="none">None (flat 0 %)</option>
          </select>
        </Field>
        <Field label="Moneyness band edges (K / F)" span={2}>
          <input className={inputClass} value={moneyEdges} onChange={(e) => setMoneyEdges(e.target.value)} />
        </Field>
        <Field label="Maturity bucket edges (years)" span={2}>
          <input className={inputClass} value={timeEdges} onChange={(e) => setTimeEdges(e.target.value)} />
        </Field>
      </div>
      <CheckRow testId="eq-validate-checks">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={useForwards && !!forwards} disabled={!forwards} onChange={(e) => setUseForwards(e.target.checked)} />
          {forwards ? 'Use the forwards of step 2 (calibration-time forwards)' : 'No forwards: the checks read the curves'}
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={fit} onChange={(e) => setFit(e.target.checked)} data-testid="eq-check-fit" /> Fit
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={arbitrage} onChange={(e) => setArbitrage(e.target.checked)} data-testid="eq-check-arbitrage" /> Arbitrage
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={arbitrage && scanGrid} disabled={!arbitrage} onChange={(e) => setScanGrid(e.target.checked)} data-testid="eq-check-arbitrage-grid" />
          Scan local vol grid
        </label>
      </CheckRow>
      {arbitrage && scanGrid && (
        <div className="text-[11px] text-warn" data-testid="eq-arbitrage-grid-warning">
          Large: returns every scanned point (about 5 000 on an 8-expiry sheet, 10 000 to 20 000 on a long one).
        </div>
      )}
      <div className={FIELD_GRID} data-testid="eq-mc-fields">
        <Field label="Monte Carlo paths">
          <input className={inputClass} value={paths} onChange={(e) => setPaths(e.target.value)} data-testid="eq-mc-paths" />
        </Field>
        <Field label="Seed">
          <input className={inputClass} value={seed} onChange={(e) => setSeed(e.target.value)} />
        </Field>
        <Field label="Steps / year">
          <input className={inputClass} value={stepsPerYear} onChange={(e) => setStepsPerYear(e.target.value)} />
        </Field>
        <Field label="Sequence">
          <select className={inputClass} value={sequence} onChange={(e) => setSequence(e.target.value as 'Sobol' | 'PseudoRandom')}>
            <option value="Sobol">Sobol</option>
            <option value="PseudoRandom">Pseudo-random</option>
          </select>
        </Field>
      </div>
      <ButtonRow testId="eq-validate-buttons">
        <RunButton label="Validate" running={call.running} elapsedMs={call.elapsedMs} onRun={() => void run(false)} onCancel={call.cancel} disabled={!market || !surfaceKey || (!fit && !arbitrage)} testId="eq-run-validate" />
        <button type="button" className={formStyles.secondaryButton} onClick={() => void run(true)} disabled={!market || !surfaceKey || call.running} data-testid="eq-run-mc">
          Run Monte Carlo
        </button>
        {disabledReason && !call.running && (
          <span className="text-xs text-fg-muted" data-testid="eq-validate-disabled-reason">{disabledReason}</span>
        )}
        {v?.timing?.total_milliseconds !== undefined && !call.running && (
          <span className="text-xs text-fg-muted tabular-nums" data-testid="eq-validate-last-run">last run {fmt(v.timing.total_milliseconds, 0)} ms</span>
        )}
      </ButtonRow>
      <ErrorBox envelope={error} message={message} />

      {v && (
        <div className="space-y-4" data-testid="eq-validate-result">
          <div className="text-xs text-fg-secondary">
            {result!.inputs.surface?.name} · {v.inputs_echo?.shape} · forwards from {v.inputs_echo?.forwards_source}
            {v.timing && <> · {fmt(v.timing.total_milliseconds, 0)} ms (fit {fmt(v.timing.fit_milliseconds, 0)}, arbitrage {fmt(v.timing.arbitrage_milliseconds, 0)}{v.timing.simulation_milliseconds !== undefined ? `, Monte Carlo ${fmt(v.timing.simulation_milliseconds, 0)}` : ''})</>}
            {savedId && (
              <Link className="ml-3 underline text-info" to={equityOptionPriceLink({ volSurfaceId: savedId, ...priceContext, dividendCurveId: dividendKey.startsWith('saved:') ? dividendKey.slice(6) : undefined })} data-testid="eq-validate-price-link">
                Price an option on this surface
              </Link>
            )}
          </div>

          <div className="space-y-2" data-testid="eq-validate-charts">
            {v.fit?.quotes && v.fit.quotes.length > 0 && <ResidualMap quotes={v.fit.quotes} maturityEdges={maturityEdges} />}
            {(v.fit?.bands || v.simulation?.bands) && <FitHeatmaps fitBands={v.fit?.bands} mcBands={v.simulation?.bands} />}
            <AtmErrorChart atm={v.fit?.atm_error_per_expiry} />
            <McErrorChart quotes={v.simulation?.quotes} maturityEdges={maturityEdges} />
            <LocalVolMap rows={v.arbitrage?.local_vol_grid?.rows} check={v.arbitrage?.local_vol_check} />
          </div>

          {v.fit && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold">Fit to quotes</h3>
              <VerdictBadge verdict={v.fit.verdict} testId="eq-verdict-fit" />
              <div className="text-xs text-fg-secondary">
                {v.fit.inside}/{v.fit.count} inside the bid/ask · RMS vol error {volPts(v.fit.rms_vol_error)} · max {volPts(v.fit.max_abs_vol_error)} · max price error {fmt(v.fit.max_abs_price_error, 4)}
              </div>
              <BandGrid table={fitTable} mode="fit" testId="eq-fit-bands" />
              <ResidualSummary
                nodes={residualNodes}
                unit={PTS_UNIT}
                colTitle="Moneyness K/F"
                testId="eq-residuals"
                caption="The same residual summary as swaption surfaces: model − market mid vol per quote, RMSE per expiry × moneyness bucket, the largest misses and the error at the money."
              />
              {(v.fit.atm_error_per_expiry ?? []).length > 0 && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-fg-secondary">At the money per expiry</summary>
                  <table className="tabular-nums mt-1">
                    <tbody>
                      {v.fit.atm_error_per_expiry!.map((a) => (
                        <tr key={a.expiry}><td className="pr-3">{a.expiry}</td><td className="pr-3">K {fmt(a.strike, 2)}</td><td className="pr-3">market {volPts(a.market_vol)}</td><td className="pr-3">model {volPts(a.model_vol)}</td><td>error {volPts(a.vol_error)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              )}
            </div>
          )}

          {smiles.length > 0 && smile && (
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-xs">
                <span className="text-fg-secondary">Smile</span>
                <select className="text-xs border rounded px-1 py-0.5" value={smileIdx} onChange={(e) => setSmileIdx(Number(e.target.value))} data-testid="eq-validate-smile-expiry">
                  {smiles.map((s, i) => <option key={s.expiry} value={i}>{s.expiry} ({s.points.filter((p) => !p.inside).length} outside)</option>)}
                </select>
              </div>
              <p className="text-[11px] text-fg-muted" data-testid="eq-smile-caption">
                Surface vol (line) against the market mid vols (points, red cross = priced outside the bid/ask).
                {band ? ` Shaded: the engine's bid and ask vols (${band.withBoth} of ${band.quotes} quotes; no shading across a quote without a bid vol).` : ' The bid/ask vol band appears when the engine returns bid/ask vols.'}
                {clamp
                  ? ` Dotted lines: the fitted region, the strike range a structured note's local vol is read in at this expiry (${clamp.scope === 'PerExpiry' ? 'per expiry' : 'surface-wide'}); beyond it the note holds the edge value.`
                  : ' No strike clamp for this surface (read unclamped).'}
              </p>
              <SmileChart
                title={`${smile.expiry}: surface vs market (mid) vols`}
                band={smileSeries?.band}
                vlines={smileSeries?.vlines}
                lines={smileSeries?.lines}
                points={smileSeries?.points}
                uirevision={`${result?.request_id ?? ''}|${smile.expiry}`}
              />
            </div>
          )}

          {v.fit && misses.length > 0 && (
            <div className="space-y-1">
              <h4 className="text-xs font-medium">Quotes outside the bid/ask ({misses.length})</h4>
              <VirtualTable rows={misses} columns={FIT_MISS_COLUMNS} height={220} testId="eq-fit-misses" />
            </div>
          )}

          {v.arbitrage && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold">Arbitrage</h3>
              <VerdictBadge verdict={v.arbitrage.verdict} testId="eq-verdict-arbitrage" />
              {v.arbitrage.local_vol_check && (
                <div className="text-xs text-fg-secondary">
                  local vol scan: {v.arbitrage.local_vol_check.points} points ({v.arbitrage.local_vol_check.times} times × {v.arbitrage.local_vol_check.strikes} strikes), {v.arbitrage.local_vol_check.refused} refused
                  {v.arbitrage.local_vol_check.min_local_variance !== undefined && <> · smallest local variance {fmt(v.arbitrage.local_vol_check.min_local_variance, 6)} at K {fmt(v.arbitrage.local_vol_check.min_local_variance_strike, 1)}, T {fmt(v.arbitrage.local_vol_check.min_local_variance_time, 4)}</>}
                </div>
              )}
              {arbPoints.length > 0 ? (
                <ul className="text-xs list-disc pl-5 text-error" data-testid="eq-arbitrage-points">
                  {arbPoints.map((p, i) => <li key={i}>{p.text}{p.strike !== undefined && p.time !== undefined ? ' (marked on the surface)' : ''}</li>)}
                </ul>
              ) : (
                <div className="text-xs text-ok">No failing point.</div>
              )}
              {(v.arbitrage.svi_slices ?? []).length > 0 && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-fg-secondary">SVI slice conditions</summary>
                  <table className="tabular-nums mt-1">
                    <thead><tr className="text-fg-muted"><th className="pr-3 text-left">Expiry</th><th className="pr-3 text-left">min g</th><th className="pr-3 text-left">at k</th><th className="pr-3 text-left">wing slope</th><th className="pr-3 text-left">min dw (calendar)</th><th className="text-left">min fwd vol</th></tr></thead>
                    <tbody>
                      {v.arbitrage.svi_slices!.map((s) => (
                        <tr key={s.expiry}><td className="pr-3">{s.expiry}</td><td className="pr-3">{fmt(s.butterfly_min_g, 5)}</td><td className="pr-3">{fmt(s.butterfly_min_g_k, 3)}</td><td className="pr-3">{fmt(s.wing_slope, 4)}</td><td className="pr-3">{fmt(s.calendar_min_dw, 6)}</td><td>{fmt(s.calendar_min_forward_vol, 4)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              )}
            </div>
          )}

          {surfacePoints.length >= 3 && (
            <div className="space-y-1">
              <label className="flex items-center gap-2 text-xs text-fg-secondary">
                <input type="checkbox" checked={markMisses} onChange={(e) => setMarkMisses(e.target.checked)} />
                Mark the {misses.length} quotes outside the bid/ask (red); arbitrage findings with a location are always marked (black)
              </label>
              <QuotePointsSurface3D points={surfacePoints} markers={markers} />
            </div>
          )}

          {v.simulation && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold">Monte Carlo repricing</h3>
              <VerdictBadge verdict={v.simulation.verdict} testId="eq-verdict-simulation" />
              <div className="text-xs text-fg-secondary">
                {v.simulation.paths} paths · {v.simulation.time_steps} steps · seed {v.simulation.seed} · {v.simulation.within_noise}/{v.simulation.count} within 3.5 SE · {v.simulation.inside}/{v.simulation.count} inside the bid/ask · max SE {fmt(v.simulation.max_standard_error, 4)} · max |vol error| {volPts(v.simulation.max_abs_vol_error)}
              </div>
              <BandGrid table={mcTable} mode="mc" testId="eq-mc-bands" />
              {mcMisses.length > 0 && (
                <div className="space-y-1">
                  <h4 className="text-xs font-medium">Outside the Monte Carlo noise ({mcMisses.length})</h4>
                  <VirtualTable rows={mcMisses} columns={MC_MISS_COLUMNS} height={220} testId="eq-mc-misses" />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </StepCard>
    </div>
  );
}
