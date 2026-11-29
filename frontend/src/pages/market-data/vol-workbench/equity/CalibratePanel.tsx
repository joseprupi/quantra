// Step 2b: calibrate a surface (POST /v1/calibrate-vol-surface): SVI per
// expiry, eSSVI or Andreasen-Huge on the sheet (with the forwards of step 2a
// pasted when present), and the per-expiry build report. Step 3
// (EquitySurfaceStep) draws the returned grid in the shared surface viewer;
// step 5 (EquitySaveStep) saves each payload (one POST /v1/vol-surfaces per
// `save` entry, name + provenance as returned, plus the saved sheet it was
// fitted on when there is one).
import { useMemo, useState } from 'react';
import { formStyles } from '../../../../components/ui/formStyles';
import type { ApiErrorEnvelope } from '../../../../lib/api/types';
import {
  buildCalibrateRequest,
  calibrateSurface,
  type CalibrateOptions,
  type MarketSelection,
} from './equityVolApi';
import { returnedPayloads } from './mapping';
import type { CalibrateResponse, FitMethod, ForwardsResponse, OptionQuoteLine } from './types';
import { CheckRow, ErrorBox, FIELD_GRID, Field, Flag, RunButton, StepCard, fmt, useLongCall } from './ui';

/** Lines above which Andreasen-Huge asks for a confirmation (it can take minutes). */
export const AH_LARGE_SHEET_LINES = 1500;

const METHOD_LABEL: Record<FitMethod, string> = {
  SviPerExpiry: 'SVI per expiry',
  Ssvi: 'eSSVI',
  AndreasenHuge: 'Andreasen-Huge',
};

const num = (s: string): number | undefined => {
  if (s.trim() === '') return undefined;
  const v = Number(s);
  return Number.isFinite(v) ? v : undefined;
};

/** "0.5, 0.75, 1, 1.25" → numbers (empty = engine default). */
export function parseMoneynessList(s: string): number[] | undefined {
  const parts = s.split(/[\s,;]+/).filter(Boolean).map(Number);
  if (parts.length === 0) return undefined;
  if (parts.some((v) => !Number.isFinite(v))) throw new Error('Strikes as moneyness: numbers separated by commas.');
  return parts;
}

export default function CalibratePanel({
  market,
  sheetLines,
  sheetQuotes,
  forwards,
  result,
  onResult,
}: {
  market: (() => Promise<MarketSelection>) | null;
  sheetLines: number;
  /** The loaded sheet's lines (the fitted region per expiry = its strikes minus the dropped ones). */
  sheetQuotes?: OptionQuoteLine[];
  forwards: ForwardsResponse | null;
  result: CalibrateResponse | null;
  /** A calibration and the sheet lines it ran on (the fitted region of step 3). */
  onResult: (r: CalibrateResponse | null, ranOn: OptionQuoteLine[] | null) => void;
}) {
  const call = useLongCall();
  const [method, setMethod] = useState<FitMethod>('SviPerExpiry');
  const [useForwards, setUseForwards] = useState(true);
  const [moneyness, setMoneyness] = useState('');
  const [enforceButterfly, setEnforceButterfly] = useState(true);
  const [enforceCalendar, setEnforceCalendar] = useState(true);
  const [minForwardVol, setMinForwardVol] = useState('');
  const [weighting, setWeighting] = useState<'Vega' | 'Uniform' | 'BidAsk'>('Vega');
  const [maxLogK, setMaxLogK] = useState('');
  const [confirmAh, setConfirmAh] = useState(false);
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const largeAh = method === 'AndreasenHuge' && sheetLines > AH_LARGE_SHEET_LINES;

  const run = async () => {
    if (!market) return;
    if (largeAh && !confirmAh) {
      setConfirmAh(true);
      return;
    }
    setConfirmAh(false);
    setError(null);
    setMessage(null);
    try {
      const opts: CalibrateOptions = {
        method,
        forwards: useForwards && forwards ? forwards.result.expiries : undefined,
        strikesAsMoneyness: parseMoneynessList(moneyness),
        svi: { enforce_butterfly: enforceButterfly, enforce_calendar: enforceCalendar, min_forward_vol: num(minForwardVol) },
        ssvi: { weighting, max_abs_log_moneyness: num(maxLogK) },
      };
      const body = buildCalibrateRequest(await market(), opts);
      const sentSheet = sheetQuotes ?? null;
      const res = await call.run((signal) => calibrateSurface(body, signal));
      if (!res.ok) {
        setError(res.envelope);
        return;
      }
      onResult(res.data, sentSheet);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  const r = result?.result;
  const payloads = useMemo(() => (r ? returnedPayloads(r) : []), [r]);

  const inputClass = formStyles.input;

  return (
    <StepCard
      step="2b"
      title="Fit: calibrate"
      subtitle="Fit a Black vol surface to the quotes. The engine returns ready-to-save payloads (Save, step 5); the surface is drawn in step 3; how good it is is the Validate step (4)."
      requestId={result?.request_id}
      testId="eq-calibrate"
    >
      <div className={FIELD_GRID} data-testid="eq-calibrate-fields">
        <Field label="Method">
          <select className={inputClass} value={method} onChange={(e) => { setMethod(e.target.value as FitMethod); setConfirmAh(false); }} data-testid="eq-method">
            <option value="SviPerExpiry">SVI per expiry</option>
            <option value="Ssvi">eSSVI</option>
            <option value="AndreasenHuge">Andreasen-Huge</option>
          </select>
        </Field>
        <Field label="Strikes as moneyness (K / spot)" span={2}>
          <input className={inputClass} value={moneyness} onChange={(e) => setMoneyness(e.target.value)} placeholder="engine default 0.5, 0.525, …, 1.5" />
        </Field>
        {method === 'SviPerExpiry' && (
          <Field label="Min forward vol">
            <input className={inputClass} value={minForwardVol} onChange={(e) => setMinForwardVol(e.target.value)} placeholder="0.01" />
          </Field>
        )}
        {method === 'Ssvi' && (
          <>
            <Field label="Weighting">
              <select className={inputClass} value={weighting} onChange={(e) => setWeighting(e.target.value as 'Vega' | 'Uniform' | 'BidAsk')}>
                <option value="Vega">Vega</option>
                <option value="Uniform">Uniform</option>
                <option value="BidAsk">Bid/ask</option>
              </select>
            </Field>
            <Field label="Max |ln(K/F)|">
              <input className={inputClass} value={maxLogK} onChange={(e) => setMaxLogK(e.target.value)} placeholder="1.0" />
            </Field>
          </>
        )}
      </div>
      <CheckRow testId="eq-calibrate-checks">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={useForwards && !!forwards} disabled={!forwards} onChange={(e) => setUseForwards(e.target.checked)} />
          {forwards ? 'Use the forwards of step 2' : 'No forwards yet: the engine fits them inside'}
        </label>
        {method === 'SviPerExpiry' && (
          <>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={enforceButterfly} onChange={(e) => setEnforceButterfly(e.target.checked)} /> Enforce butterfly
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={enforceCalendar} onChange={(e) => setEnforceCalendar(e.target.checked)} /> Enforce calendar
            </label>
          </>
        )}
      </CheckRow>
      {largeAh && (
        <div className="p-2 text-xs bg-warn-tint border border-warn-line rounded text-warn" role="alert">
          Andreasen-Huge on {sheetLines} lines can take minutes (about 20 s on a full SPX monthly sheet, longer with weeklies).
          {confirmAh ? ' Click Calibrate again to run it.' : ''}
        </div>
      )}
      <RunButton
        label={confirmAh ? `Calibrate (${METHOD_LABEL[method]}) anyway` : `Calibrate (${METHOD_LABEL[method]})`}
        running={call.running}
        elapsedMs={call.elapsedMs}
        onRun={() => void run()}
        onCancel={call.cancel}
        disabled={!market}
        testId="eq-run-calibrate"
      />
      <ErrorBox envelope={error} message={message} />

      {r && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2 items-center text-xs text-fg-secondary" data-testid="eq-calibrate-summary">
            <span>method <b>{r.method}</b></span>
            <span>forwards {r.forwards_source}</span>
            <span>{r.expiries.filter((e) => e.usable).length} of {r.expiries.length} expiries used</span>
            {payloads.map((p) => <Flag key={p.key} ok={p.arbitrageFree} label={`${p.label} local vol`} />)}
          </div>
          {r.svi_local_vol_refit_action && <div className="text-[11px] text-fg-muted">SVI local-vol refit: {r.svi_local_vol_refit_action}</div>}
          {r.vol_surface_spec_svi_note && <div className="text-[11px] text-fg-muted">{r.vol_surface_spec_svi_note}</div>}

          <div className="overflow-x-auto border border-line rounded-lg">
            <table className="w-full text-xs tabular-nums" data-testid="eq-calibrate-expiries">
              <thead className="bg-surface text-fg-secondary">
                <tr>
                  {['Expiry', 'T (y)', 'Forward', 'Used', 'Dropped', 'Fit / action', 'Calendar'].map((h) => <th key={h} className="px-2 py-1.5 text-left font-medium">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {r.expiries.map((e) => (
                  <tr key={e.expiry} className={`border-t border-line-subtle ${e.usable ? '' : 'bg-warn-tint text-warn'}`}>
                    <td className="px-2 py-1">{e.expiry}</td>
                    <td className="px-2 py-1">{fmt(e.time, 4)}</td>
                    <td className="px-2 py-1">{e.usable ? fmt(e.forward, 2) : (e.dropped_reason ?? 'not used')}</td>
                    <td className="px-2 py-1">{e.quotes_used ?? '—'}</td>
                    <td className="px-2 py-1">{e.quotes_dropped ?? '—'}</td>
                    <td className="px-2 py-1 max-w-[320px] truncate" title={e.butterfly_action}>
                      {[
                        e.svi ? `a ${fmt(e.svi.a, 5)} b ${fmt(e.svi.b, 5)} ρ ${fmt(e.svi.rho, 3)} m ${fmt(e.svi.m, 4)} σ ${fmt(e.svi.sigma, 4)}` : '',
                        e.butterfly_action ?? '',
                        e.grid_points_filled !== undefined ? `grid points filled ${e.grid_points_filled}` : '',
                      ].filter(Boolean).join(' · ')}
                    </td>
                    <td className="px-2 py-1 max-w-[240px] truncate" title={e.calendar_fit_action}>
                      {e.calendar_action ?? ''}{e.calendar_violations !== undefined ? ` (${e.calendar_violations} violations)` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

        </div>
      )}
    </StepCard>
  );
}
