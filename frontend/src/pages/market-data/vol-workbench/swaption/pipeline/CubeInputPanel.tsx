// Step 1 (swaption): the quote cube. From a saved cube (an option sheet of
// kind swaption_cube), pasted (CSV / TSV from a terminal or a spreadsheet,
// long format or an ATM matrix) or read from a saved surface's grid. The
// table below is editable (the cube lab); "Save as sheet" stores the cube
// with provenance and history like an equity option sheet.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { formStyles } from '../../../../../components/ui/formStyles';
import type { ApiErrorEnvelope } from '../../../../../lib/api/types';
import type { VolSurfaceSpec } from '../../../../../lib/storage/volSurfaces';
import { ErrorBox, StepCard } from '../../equity/ui';
import {
  VOL_UNIT_LABEL,
  cubeFromSurface,
  cubeToCsv,
  defaultVolUnit,
  isAtmOnly,
  missingNodes,
  parseCubeText,
  periodText,
  type CubeVolatilityType,
  type SwaptionCube,
  type VolUnit,
} from '../cube/cube';
import { listCubeSheets, loadCubeSheet, saveCubeSheet, type CubeSheetRef } from '../cube/cubeSheets';
import type { OptionSheetSummary } from '../../../../../lib/api/optionSheets';
import CubeTable from './CubeTable';

type Source = 'saved' | 'paste' | 'surface';

export interface LoadedCube {
  cube: SwaptionCube;
  /** The saved sheet the cube is (null: not saved, or edited since). */
  sheet: CubeSheetRef | null;
  /** Where it came from, for the label. */
  origin: string;
}

export default function CubeInputPanel({
  loaded,
  onLoaded,
  onEdited,
  asOfDate,
  swaptionSurfaces,
  defaultSwapIndexId,
  sheetParam,
  currency,
}: {
  loaded: LoadedCube | null;
  onLoaded: (next: LoadedCube) => void;
  /** A cube lab edit (the cube is no longer the saved sheet). */
  onEdited: (cube: SwaptionCube, node: string) => void;
  asOfDate: string;
  swaptionSurfaces: VolSurfaceSpec[];
  defaultSwapIndexId: string;
  /** `?sheet=<id>`: load that saved cube. */
  sheetParam?: string;
  currency: string;
}) {
  const [source, setSource] = useState<Source>(sheetParam ? 'saved' : 'paste');
  const [saved, setSaved] = useState<OptionSheetSummary[] | null>(null);
  const [savedId, setSavedId] = useState(sheetParam ?? '');
  const [text, setText] = useState('');
  const [volType, setVolType] = useState<CubeVolatilityType>('Normal');
  const [displacement, setDisplacement] = useState('');
  const [unit, setUnit] = useState<VolUnit>('bp');
  const [cubeDate, setCubeDate] = useState(asOfDate);
  const [swapIndexId, setSwapIndexId] = useState(defaultSwapIndexId);
  const [surfaceId, setSurfaceId] = useState('');
  const [problems, setProblems] = useState<Array<{ line: number; reason: string }>>([]);
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saveName, setSaveName] = useState('');
  const [busy, setBusy] = useState(false);
  const [edited, setEdited] = useState<Set<string>>(new Set());

  useEffect(() => setCubeDate((d) => d || asOfDate), [asOfDate]);
  useEffect(() => setUnit(defaultVolUnit(volType)), [volType]);

  const reloadSaved = () => {
    void listCubeSheets()
      .then((res) => {
        if (res.ok) setSaved(res.data);
        else {
          setSaved([]);
          setError(res.envelope);
        }
      })
      .catch((e) => {
        setSaved([]);
        setMessage(`Saved cubes: ${e instanceof Error ? e.message : String(e)}`);
      });
  };
  useEffect(reloadSaved, []);

  const load = async (id: string) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    const res = await loadCubeSheet(id);
    setBusy(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    setEdited(new Set());
    onLoaded({ cube: res.cube, sheet: res.sheet, origin: `saved cube “${res.sheet.name}”` });
  };
  useEffect(() => {
    if (sheetParam) void load(sheetParam);
  }, [sheetParam]);

  const readPaste = () => {
    setMessage(null);
    const disp = displacement.trim() === '' ? null : Number(displacement);
    const res = parseCubeText(text, { as_of_date: cubeDate, swap_index_id: swapIndexId.trim(), volatility_type: volType, displacement: disp }, unit);
    setProblems(res.problems);
    if (!res.cube) {
      setMessage(`Nothing read: ${res.problems[0]?.reason ?? 'empty'}.`);
      return;
    }
    setEdited(new Set());
    onLoaded({ cube: res.cube, sheet: null, origin: `pasted (${res.format === 'matrix' ? 'ATM matrix' : 'one quote per line'})` });
  };

  const readSurface = () => {
    setMessage(null);
    const spec = swaptionSurfaces.find((s) => s.id === surfaceId);
    if (!spec) return;
    const got = cubeFromSurface(spec, defaultSwapIndexId);
    if (!got) {
      setMessage(`“${spec.id}” has no quote grid (a constant or SABR-parameter surface): nothing to read.`);
      return;
    }
    if (got.linkedCells > 0) setMessage(`${got.linkedCells} cell(s) are linked to market-data quotes: their values are resolved at pricing time and are left empty here.`);
    setEdited(new Set());
    onLoaded({ cube: { ...got.cube, as_of_date: got.cube.as_of_date || asOfDate }, sheet: null, origin: `grid of surface “${spec.id}”` });
  };

  const save = async () => {
    if (!loaded) return;
    const name = saveName.trim();
    if (!name) {
      setMessage('Name the cube to save it.');
      return;
    }
    setBusy(true);
    setError(null);
    const res = await saveCubeSheet(loaded.cube, name, currency, loaded.origin);
    setBusy(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    setEdited(new Set());
    onLoaded({ ...loaded, sheet: res.sheet });
    reloadSaved();
  };

  const missing = useMemo(() => (loaded ? missingNodes(loaded.cube) : []), [loaded]);
  const cubeUnit = loaded ? defaultVolUnit(loaded.cube.volatility_type) : unit;
  const withGrid = swaptionSurfaces.filter((s) => ['AtmMatrix2D', 'SmileCube3D', 'SabrCalibrate'].includes(s.base?.shape ?? ''));
  const inputClass = formStyles.input;
  const tab = (id: Source, label: string) => (
    <button type="button" role="tab" aria-selected={source === id} onClick={() => setSource(id)} className={`px-3 py-1 text-xs rounded-lg border ${source === id ? 'bg-accent text-accent-fg border-accent' : 'border-line text-fg-secondary'}`} data-testid={`sw-source-${id}`}>
      {label}
    </button>
  );

  return (
    <StepCard step={1} title="Input: the quote cube" subtitle="Expiries × tenors × strikes as spreads from the ATM forward (ATM only = an ATM matrix), one vol per node." requestId={undefined} testId="sw-input">
      <div className="flex gap-2" role="tablist" aria-label="Cube source">
        {tab('saved', 'Saved cubes')}
        {tab('paste', 'Paste')}
        {tab('surface', 'From a saved surface')}
      </div>
      {source === 'saved' && (
        <div className="space-y-2" data-testid="sw-saved-cubes">
          {saved === null && <div className="text-xs text-fg-muted">Loading…</div>}
          {saved !== null && saved.length === 0 && <div className="text-xs text-fg-muted">No saved cube yet: paste one, then Save as sheet.</div>}
          {saved !== null && saved.length > 0 && (
            <div className="flex flex-wrap gap-2 items-end">
              <label className="text-xs text-fg-secondary">
                Saved cube
                <select className={`${inputClass} mt-1`} value={savedId} onChange={(e) => setSavedId(e.target.value)} data-testid="sw-saved-cube-select">
                  <option value="">Select…</option>
                  {saved.map((s) => <option key={s.id} value={s.id}>{s.name} · {s.underlying_id} · {s.as_of_date} · {s.lines} quotes</option>)}
                </select>
              </label>
              <button type="button" className={formStyles.secondaryButton} disabled={!savedId || busy} onClick={() => void load(savedId)} data-testid="sw-load-cube">Load</button>
              <Link to="/option-sheets" className="text-xs text-info underline">All option sheets →</Link>
            </div>
          )}
        </div>
      )}
      {source === 'paste' && (
        <div className="space-y-2" data-testid="sw-paste">
          <div className="grid grid-cols-2 md:grid-cols-6 gap-2">
            <label className="text-xs text-fg-secondary">As of<input type="date" className={`${inputClass} mt-1`} value={cubeDate} onChange={(e) => setCubeDate(e.target.value)} data-testid="sw-paste-date" /></label>
            <label className="text-xs text-fg-secondary">Swap index<input className={`${inputClass} mt-1`} value={swapIndexId} onChange={(e) => setSwapIndexId(e.target.value)} data-testid="sw-paste-swap-index" /></label>
            <label className="text-xs text-fg-secondary">Vol type
              <select className={`${inputClass} mt-1`} value={volType} onChange={(e) => setVolType(e.target.value as CubeVolatilityType)} data-testid="sw-paste-vol-type">
                <option value="Normal">Normal</option>
                <option value="Lognormal">Lognormal</option>
                <option value="ShiftedLognormal">Shifted lognormal</option>
              </select>
            </label>
            {volType === 'ShiftedLognormal' && <label className="text-xs text-fg-secondary">Displacement<input className={`${inputClass} mt-1`} value={displacement} onChange={(e) => setDisplacement(e.target.value)} placeholder="0.02" /></label>}
            <label className="text-xs text-fg-secondary">Vols in
              <select className={`${inputClass} mt-1`} value={unit} onChange={(e) => setUnit(e.target.value as VolUnit)} data-testid="sw-paste-unit">
                <option value="bp">bp</option>
                <option value="pct">%</option>
                <option value="decimal">decimal</option>
              </select>
            </label>
          </div>
          <textarea
            className={`${inputClass} font-mono h-40`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={'expiry,tenor,strike_bp,vol\n1Y,5Y,-50,74.1\n1Y,5Y,ATM,71.8\n…\n\nor an ATM matrix:\n,1Y,5Y,10Y\n1Y,70.2,71.8,69.5\n…'}
            data-testid="sw-paste-text"
          />
          <button type="button" className={formStyles.primaryButton} onClick={readPaste} disabled={!text.trim() || !swapIndexId.trim() || !cubeDate} data-testid="sw-read-paste">Read cube</button>
          {problems.length > 0 && (
            <ul className="text-xs text-warn list-disc pl-5" data-testid="sw-paste-problems">
              {problems.slice(0, 8).map((p) => <li key={`${p.line}-${p.reason}`}>line {p.line}: {p.reason}</li>)}
              {problems.length > 8 && <li>… {problems.length - 8} more</li>}
            </ul>
          )}
        </div>
      )}
      {source === 'surface' && (
        <div className="flex flex-wrap gap-2 items-end" data-testid="sw-from-surface">
          <label className="text-xs text-fg-secondary">Saved surface
            <select className={`${inputClass} mt-1`} value={surfaceId} onChange={(e) => setSurfaceId(e.target.value)} data-testid="sw-from-surface-select">
              <option value="">Select…</option>
              {withGrid.map((s) => <option key={s.id} value={s.id}>{s.id} · {s.base?.shape}</option>)}
            </select>
          </label>
          <button type="button" className={formStyles.secondaryButton} disabled={!surfaceId} onClick={readSurface} data-testid="sw-read-surface">Read its grid</button>
          {withGrid.length === 0 && <span className="text-xs text-fg-muted">No saved swaption surface with a quote grid (ATM matrix, smile cube, SABR calibration).</span>}
        </div>
      )}
      <ErrorBox envelope={error} message={message} />

      {loaded && (
        <div className="space-y-2" data-testid="sw-cube-loaded">
          <div className="flex flex-wrap gap-3 items-center text-xs text-fg-secondary" data-testid="sw-cube-summary">
            <span><b>{loaded.cube.swap_index_id}</b></span>
            <span>as of {loaded.cube.as_of_date}</span>
            <span>{loaded.cube.volatility_type} vols in {VOL_UNIT_LABEL[cubeUnit]}</span>
            <span>{loaded.cube.expiries.length} expiries ({loaded.cube.expiries.map(periodText).join(', ')})</span>
            <span>{loaded.cube.tenors.length} tenors</span>
            <span>{isAtmOnly(loaded.cube) ? 'ATM only' : `${loaded.cube.strikes.length} strikes`}</span>
            <span className="px-1.5 py-0.5 rounded border border-line" data-testid="sw-cube-origin">{loaded.sheet && edited.size === 0 ? `saved sheet “${loaded.sheet.name}”` : edited.size > 0 ? `edited (${edited.size} node${edited.size === 1 ? '' : 's'}), not saved` : `${loaded.origin}, not saved`}</span>
            {missing.length > 0 && <span className="text-warn" data-testid="sw-cube-missing">{missing.length} node(s) without a quote</span>}
          </div>
          <CubeTable
            cube={loaded.cube}
            unit={cubeUnit}
            editedNodes={edited}
            onEdit={(next, node) => {
              setEdited((s) => new Set(s).add(node));
              onEdited(next, node);
            }}
          />
          <div className="flex flex-wrap gap-2 items-center">
            {(!loaded.sheet || edited.size > 0) && (
              <>
                <input className="text-xs border border-line-strong rounded px-2 py-1 w-72" value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder="Name of the cube" aria-label="Name of the cube" data-testid="sw-cube-name" />
                <button type="button" className={formStyles.secondaryButton} disabled={busy} onClick={() => void save()} data-testid="sw-save-cube">Save as sheet</button>
              </>
            )}
            {loaded.sheet && edited.size === 0 && <span className="text-xs text-fg-muted" data-testid="sw-cube-sheet-id">sheet {loaded.sheet.id}</span>}
            <button type="button" className="text-xs underline text-info" onClick={() => { setText(cubeToCsv(loaded.cube, cubeUnit)); setUnit(cubeUnit); setVolType(loaded.cube.volatility_type); setSwapIndexId(loaded.cube.swap_index_id); setCubeDate(loaded.cube.as_of_date); setSource('paste'); }} data-testid="sw-cube-to-text">
              Edit as text
            </button>
          </div>
        </div>
      )}
    </StepCard>
  );
}
