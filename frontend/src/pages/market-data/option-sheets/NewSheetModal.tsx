// New option sheet: upload / paste (CSV in the vendor EOD format or the
// engine JSON sheet → parse preview → name → save), or generate a synthetic
// sheet server-side (model prices + measured spreads on a saved pricing
// curve the sheet is dated at, and a flat dividend yield).
import { useEffect, useMemo, useState } from 'react';
import { formStyles } from '../../../components/ui/formStyles';
import {
  GENERATOR_DEFAULT_DIVIDEND_YIELD,
  GENERATOR_UNAVAILABLE,
  createOptionSheet,
  generateOptionSheet,
  type GeneratorProfile,
  type GeneratorRegime,
  type OptionSheetSummary,
} from '../../../lib/api/optionSheets';
import type { ApiErrorEnvelope } from '../../../lib/api/types';
import { ensureCurvesLoaded, getSavedCurves } from '../../../lib/storage/curves';
import type { Curve } from '../../../lib/types';
import CurveSelect, { curveDateProblem } from '../vol-workbench/equity/CurveSelect';
import { marketCurves } from '../vol-workbench/equity/MarketFields';
import { parseSheet } from '../vol-workbench/equity/equityVolApi';
import { summarizeSheet } from '../vol-workbench/equity/mapping';
import type { SheetResponse } from '../vol-workbench/equity/types';
import { fmtNum } from './format';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import { describeApiError } from '../../../lib/api/apiError';

const num = (s: string): number | undefined => {
  if (s.trim() === '') return undefined;
  const v = Number(s);
  return Number.isFinite(v) ? v : undefined;
};

export const PROFILES: Array<{ id: GeneratorProfile; label: string }> = [
  { id: 'index_a', label: 'Index A (SPX-like)' },
  { id: 'index_b', label: 'Index B (NDX-like)' },
  { id: 'index_c', label: 'Index C (RUT-like)' },
];

/** What the parse step reports besides the lines: dropped expiries, roots, warnings. */
export function parseWarnings(data: SheetResponse): string[] {
  const out: string[] = [];
  const src = data.source ?? {};
  const w = (src as { warnings?: unknown }).warnings;
  if (Array.isArray(w)) for (const x of w) out.push(String(x));
  if (src.expiries_dropped_min_days && src.expiries_dropped_min_days.length > 0) {
    out.push(`${src.expiries_dropped_min_days.length} expiries dropped by the minimum days to expiry`);
  }
  if (src.roots_present && src.roots_present.length > 1) {
    out.push(`roots present: ${src.roots_present.join(', ')}; used ${src.root_used ?? 'all'}`);
  }
  return out;
}

function ErrorLine({ envelope, message }: { envelope?: ApiErrorEnvelope | null; message?: string | null }) {
  if (!envelope && !message) return null;
  const details = envelope?.details?.slice(0, 5) ?? [];
  return (
    <div className="p-2 rounded border border-error-line bg-error-tint text-xs text-error" data-testid="os-new-error">
      {envelope ? describeApiError({ envelope }, 'option sheet').message : message}
      {details.length > 0 && (
        <ul className="list-disc ml-4 mt-1">
          {details.map((d, i) => <li key={i}>{Object.entries(d).map(([k, v]) => `${k} ${String(v)}`).join(', ')}</li>)}
        </ul>
      )}
    </div>
  );
}

function UploadTab({ onCreated }: { onCreated: (s: OptionSheetSummary) => void }) {
  const [text, setText] = useState('');
  const [fromFile, setFromFile] = useState<string | null>(null);
  const [quoteDate, setQuoteDate] = useState('');
  const [spot, setSpot] = useState('');
  const [root, setRoot] = useState('');
  const [minDays, setMinDays] = useState('');
  const [preview, setPreview] = useState<SheetResponse | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const summary = useMemo(() => (preview ? summarizeSheet(preview.sheet) : null), [preview]);

  const read = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    setPreview(null);
    try {
      const res = await parseSheet({ text, quoteDate: quoteDate || undefined, spot: num(spot), root: root.trim() || undefined, minDaysToExpiry: num(minDays) });
      if (!res.ok) {
        setError(res.envelope);
        return;
      }
      setPreview(res.data);
      if (!name) setName(`${res.data.sheet.underlying_id} ${res.data.as_of_date}`);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!preview) return;
    if (preview.licensed) {
      setMessage('Licensed quotes cannot be saved as a sheet.');
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    const res = await createOptionSheet({ name: name.trim(), kind: fromFile ? 'uploaded' : 'pasted', from_parse: preview, currency: 'USD' });
    setBusy(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    onCreated(res.data);
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setText(await file.text());
    setFromFile(file.name);
    setPreview(null);
  };

  return (
    <div className="space-y-3" data-testid="os-upload-tab">
      <textarea
        className={`${formStyles.input} font-mono text-[11px] h-36`}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setFromFile(null);
          setPreview(null);
        }}
        placeholder="CSV with vendor EOD columns (expiration, strike, option_type, bid_eod, ask_eod, …) or the engine JSON sheet {id, underlying_id, option_style, quotes:[…]}"
        aria-label="Sheet text"
        data-testid="os-paste"
      />
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 items-end">
        <div className="col-span-2 md:col-span-1">
          <label className={formStyles.label}>File</label>
          <input type="file" accept=".csv,.json,.txt" className="text-xs" onChange={(e) => void onFile(e.target.files?.[0])} data-testid="os-file" />
        </div>
        <div>
          <label className={formStyles.label}>Quote date (as of)</label>
          <input type="date" className={formStyles.input} value={quoteDate} onChange={(e) => setQuoteDate(e.target.value)} data-testid="os-quote-date" />
        </div>
        <div>
          <label className={formStyles.label}>Spot</label>
          <input className={formStyles.input} value={spot} onChange={(e) => setSpot(e.target.value)} placeholder="required for JSON" data-testid="os-spot" />
        </div>
        <div>
          <label className={formStyles.label}>Root (CSV)</label>
          <input className={formStyles.input} value={root} onChange={(e) => setRoot(e.target.value)} placeholder="if several" />
        </div>
        <div>
          <label className={formStyles.label}>Min days to expiry</label>
          <input className={formStyles.input} value={minDays} onChange={(e) => setMinDays(e.target.value)} placeholder="all" />
        </div>
      </div>
      <button type="button" className={formStyles.secondaryButton} onClick={() => void read()} disabled={busy || !text.trim()} data-testid="os-read">
        {busy && !preview ? 'Reading…' : 'Preview'}
      </button>
      <ErrorLine envelope={error} message={message} />
      {preview && summary && (
        <div className="border border-line rounded-lg p-3 space-y-2" data-testid="os-preview">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-secondary tabular-nums">
            <span>underlying <b>{preview.sheet.underlying_id}</b></span>
            <span>as of <b>{preview.as_of_date}</b></span>
            <span>spot <b data-testid="os-preview-spot">{fmtNum(preview.spot.value, 2)}</b></span>
            <span><b data-testid="os-preview-lines">{summary.lines}</b> lines</span>
            <span><b data-testid="os-preview-expiries">{summary.expiries.length}</b> expiries</span>
            <span>strikes {fmtNum(summary.strikeMin, 0)}–{fmtNum(summary.strikeMax, 0)}</span>
            {fromFile && <span>file {fromFile}</span>}
          </div>
          {parseWarnings(preview).length > 0 && (
            <ul className="text-[11px] text-warn list-disc ml-4" data-testid="os-preview-warnings">
              {parseWarnings(preview).map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[280px]">
              <label className={formStyles.label}>Name</label>
              <input className={formStyles.input} value={name} onChange={(e) => setName(e.target.value)} data-testid="os-name" />
            </div>
            <button type="button" className={formStyles.primaryButton} onClick={() => void save()} disabled={busy || !name.trim()} data-testid="os-save">
              {busy ? 'Saving…' : 'Save sheet'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Today as an ISO date (local calendar). */
export function todayIso(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** A dividend yield in percent for the form (`0.013` → `"1.3"`). */
export const yieldPct = (q: number) => String(Number((q * 100).toFixed(6)));

/** Curves the generator can price on: the currency's, any role but inflation. */
export function generatorCurves(curves: Curve[], currency: string): Curve[] {
  return marketCurves(curves).filter((c) => !currency || c.currency === currency);
}

function GenerateTab({ onCreated }: { onCreated: (s: OptionSheetSummary) => void }) {
  const [profile, setProfile] = useState<GeneratorProfile>('index_c');
  const [allCurves, setAllCurves] = useState<Curve[] | null>(null);
  const [currency, setCurrency] = useState('USD');
  const [curveId, setCurveId] = useState('');
  const [divYield, setDivYield] = useState(yieldPct(GENERATOR_DEFAULT_DIVIDEND_YIELD.index_c));
  const today = todayIso();
  useEffect(() => {
    let cancelled = false;
    void ensureCurvesLoaded().then(() => {
      if (!cancelled) setAllCurves(getSavedCurves());
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const currencies = useMemo(
    () => Array.from(new Set(marketCurves(allCurves ?? []).map((c) => c.currency).filter(Boolean))).sort(),
    [allCurves],
  );
  const curves = useMemo(() => generatorCurves(allCurves ?? [], currency), [allCurves, currency]);
  const curve = curves.find((c) => c.id === curveId);
  const curveProblem = curveDateProblem(curve, today, 'today', { requireDate: true });
  const [regime, setRegime] = useState<GeneratorRegime>('calm');
  const [seed, setSeed] = useState('7');
  const [defects, setDefects] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const label = PROFILES.find((p) => p.id === profile)?.label ?? profile;
  const defaultName = `${label}, ${regime}, seed ${seed}${defects ? ', with defects' : ''}`;

  const generate = async () => {
    const s = Number(seed);
    if (!Number.isInteger(s) || s < 0) {
      setError({ code: 'invalid_seed', error: 'The seed is a non-negative integer.' });
      return;
    }
    if (!curve || curveProblem) {
      setError({ code: 'invalid_curve', error: curve ? `The pricing curve is ${curveProblem}.` : 'Pick the pricing curve.' });
      return;
    }
    let dividendYield: number | undefined;
    if (divYield.trim() !== '') {
      const q = Number(divYield);
      if (!Number.isFinite(q)) {
        setError({ code: 'invalid_dividend_yield', error: 'The dividend yield is a number in percent (e.g. 1.3).' });
        return;
      }
      dividendYield = q / 100;
    }
    setBusy(true);
    setError(null);
    setUnavailable(null);
    const res = await generateOptionSheet({
      name: name.trim() || defaultName,
      profile,
      regime,
      seed: s,
      defects,
      discount_curve_id: curve.id,
      currency: curve.currency || currency,
      ...(dividendYield !== undefined ? { dividend_yield: dividendYield } : {}),
    });
    setBusy(false);
    if (!res.ok) {
      if (res.envelope.code === GENERATOR_UNAVAILABLE) setUnavailable(res.envelope.error);
      else setError(res.envelope);
      return;
    }
    onCreated(res.data);
  };

  return (
    <div className="space-y-3" data-testid="os-generate-tab">
      <p className="text-xs text-fg-muted">
        A synthetic sheet: model prices (Heston calm, Bates-like stressed) with bid/ask spreads and listings shaped like an index
        sheet, discounted on the pricing curve you pick (the sheet is dated at its reference date) with a flat dividend yield.
        Generated on the server; a large profile takes a few seconds.
      </p>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 items-start">
        <div>
          <label className={formStyles.label}>Currency</label>
          <select
            className={formStyles.input}
            value={currency}
            onChange={(e) => {
              setCurrency(e.target.value);
              setCurveId('');
            }}
            data-testid="os-gen-currency"
          >
            {(currencies.includes(currency) ? currencies : [currency, ...currencies]).map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div className="col-span-2">
          <CurveSelect
            label="Pricing curve"
            curves={curves}
            value={curveId}
            onChange={setCurveId}
            asOf={today}
            asOfLabel="today"
            requireDate
            testId="os-gen-curve"
          />
          {allCurves !== null && curves.length === 0 && (
            <p className="text-[11px] text-fg-muted mt-1" data-testid="os-gen-no-curves">No saved {currency} curve: build one in Curves first.</p>
          )}
          {curve && !curveProblem && (
            <p className="text-[11px] text-fg-muted mt-1" data-testid="os-gen-sheet-date">The sheet will be dated {curve.reference_date}.</p>
          )}
        </div>
        <div>
          <label className={formStyles.label}>Dividend yield (%)</label>
          <input className={formStyles.input} value={divYield} onChange={(e) => setDivYield(e.target.value)} inputMode="decimal" data-testid="os-gen-dividend-yield" />
        </div>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 items-end">
        <div>
          <label className={formStyles.label}>Profile</label>
          <select
            className={formStyles.input}
            value={profile}
            onChange={(e) => {
              const p = e.target.value as GeneratorProfile;
              // The dividend yield follows the profile's default unless edited away from the old default.
              if (divYield === yieldPct(GENERATOR_DEFAULT_DIVIDEND_YIELD[profile]) || divYield.trim() === '') setDivYield(yieldPct(GENERATOR_DEFAULT_DIVIDEND_YIELD[p]));
              setProfile(p);
            }}
            data-testid="os-gen-profile"
          >
            {PROFILES.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </div>
        <div>
          <label className={formStyles.label}>Regime</label>
          <select className={formStyles.input} value={regime} onChange={(e) => setRegime(e.target.value as GeneratorRegime)} data-testid="os-gen-regime">
            <option value="calm">Calm</option>
            <option value="stressed">Stressed</option>
          </select>
        </div>
        <div>
          <label className={formStyles.label}>Seed</label>
          <input className={formStyles.input} value={seed} onChange={(e) => setSeed(e.target.value)} inputMode="numeric" data-testid="os-gen-seed" />
        </div>
        <label className="flex items-center gap-2 text-xs text-fg-secondary pb-2">
          <input type="checkbox" checked={defects} onChange={(e) => setDefects(e.target.checked)} data-testid="os-gen-defects" />
          With defects (crossed quotes, a calendar-violating expiry, stale lines)
        </label>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[320px]">
          <label className={formStyles.label}>Name</label>
          <input className={formStyles.input} value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} data-testid="os-gen-name" />
        </div>
        <button type="button" className={formStyles.primaryButton} onClick={() => void generate()} disabled={busy || !curve || !!curveProblem} data-testid="os-generate">
          {busy ? 'Generating…' : 'Generate'}
        </button>
      </div>
      {unavailable !== null && (
        <div className="p-2 rounded border border-line bg-surface-sunken text-xs text-fg-secondary" data-testid="os-generator-unavailable">
          The sheet generator is not installed on this deployment (it needs QuantLib in the orchestrator image). Upload or paste a
          sheet instead.
          {unavailable && <div className="mt-1 font-mono text-[10px] text-fg-muted">{GENERATOR_UNAVAILABLE}: {unavailable}</div>}
        </div>
      )}
      <ErrorLine envelope={error} />
    </div>
  );
}

export default function NewSheetModal({ onClose, onCreated }: { onClose: () => void; onCreated: (s: OptionSheetSummary) => void }) {
  const [tab, setTab] = useState<'upload' | 'generate'>('upload');
  useEscapeKey(onClose);
  const tabClass = (on: boolean) =>
    `px-3 py-2 text-sm border-b-2 -mb-px ${on ? 'border-accent text-fg font-medium' : 'border-transparent text-fg-muted hover:text-fg'}`;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="New option sheet">
      <div className="w-full max-w-3xl bg-surface-raised rounded-xl border border-line shadow-lg p-5 max-h-[90vh] overflow-y-auto" data-testid="os-new-modal">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold text-fg">New option sheet</h2>
          <button type="button" onClick={onClose} className="text-fg-muted hover:text-fg text-xl leading-none" aria-label="Close">×</button>
        </div>
        <div className="flex gap-2 border-b border-line mb-4" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'upload'} className={tabClass(tab === 'upload')} onClick={() => setTab('upload')} data-testid="os-tab-upload">
            Upload / paste
          </button>
          <button type="button" role="tab" aria-selected={tab === 'generate'} className={tabClass(tab === 'generate')} onClick={() => setTab('generate')} data-testid="os-tab-generate">
            Generate synthetic
          </button>
        </div>
        {tab === 'upload' ? <UploadTab onCreated={onCreated} /> : <GenerateTab onCreated={onCreated} />}
      </div>
    </div>
  );
}
