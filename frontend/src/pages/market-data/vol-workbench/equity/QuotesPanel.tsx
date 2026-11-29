// Step 1: the option-quote sheet. From a saved option sheet (Market Data →
// Option sheets: synthetic, published, uploaded, pasted, edited), the
// licensed table (underlying → quote date → root → snapshot; kept in memory
// only, never saved) or pasted / uploaded here (CSV in the vendor EOD
// format, or the engine's JSON sheet), read, then saved as a sheet. Every
// sheet is labelled with its kind. `?sheet=<id>` loads (and highlights) a saved sheet;
// `?underlying=&quote_date=&root=&snapshot=` preselects a licensed-table sheet.
// Default tab: `?sheet=` → saved; else the remembered tab; else saved when any
// exist, else the table, else paste.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { formStyles } from '../../../../components/ui/formStyles';
import { createOptionSheet, isSwaptionCube, listAllOptionSheets, type OptionSheetSummary } from '../../../../lib/api/optionSheets';
import type { ApiErrorEnvelope } from '../../../../lib/api/types';
import SheetEntityPicker from './SheetEntityPicker';
import { fetchSheet, fetchUnderlyings, parseSheet, type SheetSelection } from './equityVolApi';
import { expiryOverview, filterQuoteLines, rootsFor, summarizeSheet } from './mapping';
import { entitySelection, loadSheetEntity } from './sheetEntity';
import { isMissingSpotError, missingSpotMessage, spotFromLabel } from './spotSource';
import { sheetKindOf } from './sheetKind';
import type { OptionQuoteLine, SheetResponse, UnderlyingsResponse } from './types';
import { initialQuotesTab, readQuotesTab, readTableParams, writeQuotesTab, type QuotesTab } from './quotesSource';
import { ErrorBox, LicenceChip, StepCard, VirtualTable, fmt, type Column } from './ui';

const num = (s: string): number | undefined => {
  if (s.trim() === '') return undefined;
  const v = Number(s);
  return Number.isFinite(v) ? v : undefined;
};

const QUOTE_COLUMNS: Column<OptionQuoteLine>[] = [
  { key: 'expiry', label: 'Expiry', render: (q) => q.expiry },
  { key: 'strike', label: 'Strike', render: (q) => fmt(q.strike, 2) },
  { key: 'cb', label: 'Call bid', render: (q) => fmt(q.call_bid, 2) },
  { key: 'ca', label: 'Call ask', render: (q) => fmt(q.call_ask, 2) },
  { key: 'pb', label: 'Put bid', render: (q) => fmt(q.put_bid, 2) },
  { key: 'pa', label: 'Put ask', render: (q) => fmt(q.put_ask, 2) },
  { key: 'coi', label: 'Call OI', render: (q) => fmt(q.call_open_interest, 0) },
  { key: 'poi', label: 'Put OI', render: (q) => fmt(q.put_open_interest, 0) },
];

export default function QuotesPanel({
  loaded,
  onLoaded,
}: {
  loaded: { selection: SheetSelection; data: SheetResponse } | null;
  onLoaded: (selection: SheetSelection, data: SheetResponse) => void;
}) {
  const [searchParams] = useSearchParams();
  const sheetParam = searchParams.get('sheet') ?? '';
  // Read once on mount (the URL's selection and the remembered tab).
  const [tableParams] = useState(() => readTableParams(searchParams));
  const [mode, setModeState] = useState<QuotesTab>(() => (sheetParam ? 'saved' : tableParams ? 'table' : readQuotesTab() ?? 'saved'));
  // A tab the user picked before both sources answered is not overridden.
  const userPicked = useRef(false);
  const setMode = (tab: QuotesTab) => {
    userPicked.current = true;
    setModeState(tab);
    writeQuotesTab(tab);
  };
  const [saved, setSaved] = useState<OptionSheetSummary[] | null>(null);
  const [savedError, setSavedError] = useState<ApiErrorEnvelope | null>(null);
  const [savedId, setSavedId] = useState(sheetParam);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<UnderlyingsResponse | null>(null);
  const [catalogError, setCatalogError] = useState<ApiErrorEnvelope | null>(null);
  const [underlying, setUnderlying] = useState('');
  const [quoteDate, setQuoteDate] = useState('');
  const [root, setRoot] = useState('');
  const [snapshot, setSnapshot] = useState<'eod' | '1545'>('eod');
  const [minDays, setMinDays] = useState('');
  const [spot, setSpot] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [pasteDate, setPasteDate] = useState('');
  const [pasteRoot, setPasteRoot] = useState('');
  const [pasteFromFile, setPasteFromFile] = useState(false);
  // The last pasted sheet read (not saved yet) and the name to save it under.
  const [pasted, setPasted] = useState<SheetResponse | null>(null);
  const [saveName, setSaveName] = useState('');
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [filterExpiry, setFilterExpiry] = useState('');
  const [filterKMin, setFilterKMin] = useState('');
  const [filterKMax, setFilterKMax] = useState('');
  // Set when a licensed sheet failed for want of an underlying price.
  const [spotMissing, setSpotMissing] = useState<{ underlying: string; quoteDate: string; detail: string } | null>(null);
  const spotInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (spotMissing) spotInputRef.current?.focus();
  }, [spotMissing]);

  const loadSaved = async (id: string, summary?: OptionSheetSummary) => {
    setLoadingId(id);
    setSavedId(id);
    setError(null);
    setMessage(null);
    const res = await loadSheetEntity(id, summary);
    setLoadingId(null);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    onLoaded(res.selection, res.data);
  };

  useEffect(() => {
    let cancelled = false;
    // Both sources at once; the tab is chosen once both answered
    // (initialQuotesTab). `?sheet=` loads that sheet.
    const savedP = listAllOptionSheets().then((res) => {
      if (cancelled) return [] as OptionSheetSummary[];
      if (!res.ok) {
        setSavedError(res.envelope);
        setSaved([]);
        return [] as OptionSheetSummary[];
      }
      // Swaption quote cubes are option sheets too, read by the swaption area.
      const equity = res.data.filter((s) => !isSwaptionCube(s));
      setSaved(equity);
      return equity;
    });
    if (sheetParam) {
      void savedP.then((list) => {
        if (!cancelled) void loadSaved(sheetParam, list.find((s) => s.id === sheetParam));
      });
    }
    const pickTab = (savedCount: number, tableAvailable: boolean) => {
      if (cancelled || userPicked.current) return;
      setModeState(initialQuotesTab({ sheetParam: !!sheetParam, tableParam: !!tableParams, remembered: readQuotesTab(), savedCount, tableAvailable }));
    };
    void fetchUnderlyings().then(async (res) => {
      if (cancelled) return;
      if (!res.ok || res.data.available === false) {
        setCatalogError(
          res.ok
            ? { code: 'option_quotes_unavailable', error: res.data.reason || 'This install has no option-quote table.' }
            : res.envelope,
        );
        const list = await savedP;
        pickTab(list.length, false);
        return;
      }
      setCatalog(res.data);
      // The URL's selection when the table has it, else the first underlying's last date.
      const wanted = tableParams ? res.data.items.find((i) => i.underlying === tableParams.underlying) : undefined;
      const first = wanted ?? res.data.items[0];
      if (first) {
        setUnderlying(first.underlying);
        const d = (wanted && tableParams?.quoteDate ? first.quote_dates.find((q) => q.quote_date === tableParams.quoteDate) : undefined)
          ?? first.quote_dates[first.quote_dates.length - 1];
        if (d) {
          setQuoteDate(d.quote_date);
          const r = wanted && tableParams?.root ? d.roots.find((x) => x.root === tableParams.root) : undefined;
          setRoot(r?.root ?? d.roots[0]?.root ?? '');
        }
      }
      if (wanted && tableParams?.snapshot) setSnapshot(tableParams.snapshot);
      const list = await savedP;
      pickTab(list.length, true);
    });
    return () => {
      cancelled = true;
    };
    // The URL's sheet is read once, on mount.
  }, []);

  const item = catalog?.items.find((i) => i.underlying === underlying);
  const roots = catalog ? rootsFor(catalog.items, underlying, quoteDate) : [];

  const loadTable = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    setSpotMissing(null);
    const res = await fetchSheet({ underlying, quoteDate, snapshot, root, minDaysToExpiry: num(minDays), spot: num(spot) });
    setBusy(false);
    if (!res.ok) {
      if (isMissingSpotError(res.envelope)) {
        setSpotMissing({ underlying, quoteDate, detail: res.envelope.error });
      } else {
        setError(res.envelope);
      }
      return;
    }
    onLoaded(
      {
        kind: 'table',
        underlying,
        quoteDate,
        snapshot,
        root,
        minDaysToExpiry: num(minDays),
        underlyingId: item?.underlying_id,
        spot: num(spot),
      },
      res.data,
    );
  };

  const loadPaste = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await parseSheet({
        text: pasteText,
        quoteDate: pasteDate || undefined,
        spot: num(spot),
        snapshot,
        root: pasteRoot.trim() || undefined,
        minDaysToExpiry: num(minDays),
      });
      if (!res.ok) {
        setError(res.envelope);
        return;
      }
      setPasted(res.data);
      onLoaded({ kind: 'pasted', parsed: res.data }, res.data);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Save the read paste as an option sheet; the workbench then works on the saved entity.
  const savePasted = async () => {
    if (!pasted || pasted.licensed) return;
    const name = saveName.trim();
    if (!name) {
      setMessage('Name the sheet first.');
      return;
    }
    setSaving(true);
    setError(null);
    setMessage(null);
    const res = await createOptionSheet({
      name,
      kind: pasteFromFile ? 'uploaded' : 'pasted',
      from_parse: pasted,
      currency: 'USD',
    });
    setSaving(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    const summary = res.data;
    setSaved((list) => [summary, ...(list ?? []).filter((s) => s.id !== summary.id)]);
    setSavedId(summary.id);
    setPasted(null);
    setSaveName('');
    setMessage(null);
    const selection = entitySelection(summary, { ...pasted, licensed: false });
    onLoaded(selection, selection.parsed);
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setPasteText(await file.text());
    setPasteFromFile(true);
  };

  const data = loaded?.data;
  const summary = useMemo(() => (data ? summarizeSheet(data.sheet) : null), [data]);
  const overview = useMemo(() => (data ? expiryOverview(data.sheet) : []), [data]);
  const rows = useMemo(
    () => (data ? filterQuoteLines(data.sheet, { expiry: filterExpiry || undefined, strikeMin: num(filterKMin), strikeMax: num(filterKMax) }) : []),
    [data, filterExpiry, filterKMin, filterKMax],
  );

  const inputClass = formStyles.input;
  const labelClass = formStyles.label;

  return (
    <StepCard step={1} title="Quotes" subtitle="The option-quote sheet the forwards, the surface and the checks read." testId="eq-quotes">
      <div className="flex gap-2 text-xs">
        <button
          type="button"
          className={`px-3 py-1 rounded border ${mode === 'saved' ? 'bg-accent text-accent-fg' : 'bg-surface-raised'}`}
          onClick={() => setMode('saved')}
          data-testid="eq-mode-saved"
        >
          Saved sheets
        </button>
        {catalog && (
          <button type="button" className={`px-3 py-1 rounded border ${mode === 'table' ? 'bg-accent text-accent-fg' : 'bg-surface-raised'}`} onClick={() => setMode('table')} data-testid="eq-mode-table">
            Option-quote table
          </button>
        )}
        <button type="button" className={`px-3 py-1 rounded border ${mode === 'paste' ? 'bg-accent text-accent-fg' : 'bg-surface-raised'}`} onClick={() => setMode('paste')} data-testid="eq-mode-paste">
          Paste / upload a sheet
        </button>
      </div>
      {catalogError && (
        <div className="p-2 text-xs bg-surface-sunken border border-line rounded text-fg-secondary" data-testid="eq-no-licensed">
          {catalogError.code === 'option_quotes_unavailable'
            ? `No licensed quotes on this deployment; ${saved && saved.length > 0 ? 'load a saved sheet or paste one.' : 'paste a sheet.'}`
            : `Option-quote table unavailable (${catalogError.code}); ${saved && saved.length > 0 ? 'load a saved sheet or paste one.' : 'paste a sheet.'}`}
        </div>
      )}

      {mode === 'saved' && (
        <div className="space-y-2">
          {saved === null && <div className="text-xs text-fg-disabled">Loading option sheets…</div>}
          {savedError && (
            <div className="p-2 text-xs bg-surface-sunken border border-line rounded text-fg-secondary" data-testid="eq-sheets-unavailable">
              Option sheets unavailable ({savedError.code}); paste a sheet.
            </div>
          )}
          {saved !== null && !savedError && (
            <SheetEntityPicker
              sheets={saved}
              highlightId={savedId}
              onLoad={(s) => void loadSaved(s.id, s)}
              loadingId={loadingId}
              loadedId={loaded?.selection.kind === 'entity' ? loaded.selection.id : null}
            />
          )}
        </div>
      )}

      {mode === 'table' && catalog && (
        <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
          <div>
            <label className={labelClass}>Underlying</label>
            <select className={inputClass} value={underlying} onChange={(e) => {
              const u = e.target.value;
              setUnderlying(u);
              const it = catalog.items.find((i) => i.underlying === u);
              const d = it?.quote_dates[it.quote_dates.length - 1];
              setQuoteDate(d?.quote_date ?? '');
              setRoot(d?.roots[0]?.root ?? '');
            }} data-testid="eq-underlying">
              {catalog.items.map((i) => <option key={i.underlying} value={i.underlying}>{i.underlying}</option>)}
            </select>
          </div>
          <div>
            <label className={labelClass}>Quote date</label>
            <select className={inputClass} value={quoteDate} onChange={(e) => { setQuoteDate(e.target.value); setRoot(rootsFor(catalog.items, underlying, e.target.value)[0]?.root ?? ''); }} data-testid="eq-quote-date">
              {(item?.quote_dates ?? []).map((d) => <option key={d.quote_date} value={d.quote_date}>{d.quote_date}</option>)}
            </select>
          </div>
          <div>
            <label className={labelClass}>Root</label>
            <select className={inputClass} value={root} onChange={(e) => setRoot(e.target.value)} data-testid="eq-root">
              {roots.map((r) => (
                <option key={r.root} value={r.root}>{r.root} ({r.rows} rows, {r.expiries} expiries to {r.last_expiry})</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelClass}>Snapshot</label>
            <select className={inputClass} value={snapshot} onChange={(e) => setSnapshot(e.target.value as 'eod' | '1545')}>
              <option value="eod">End of day</option>
              <option value="1545">15:45</option>
            </select>
          </div>
          <div>
            <label className={labelClass}>Min days to expiry</label>
            <input className={inputClass} value={minDays} onChange={(e) => setMinDays(e.target.value)} placeholder="all" />
          </div>
          <div>
            <label className={labelClass}>Spot override</label>
            <input
              ref={spotInputRef}
              className={`${inputClass} ${spotMissing ? 'border-warn-line ring-2 ring-amber-300' : ''}`}
              value={spot}
              onChange={(e) => setSpot(e.target.value)}
              placeholder="bid/ask mid"
              aria-invalid={spotMissing ? true : undefined}
              aria-describedby={spotMissing ? 'eq-spot-missing' : undefined}
              data-testid="eq-spot-override"
            />
          </div>
          {spotMissing && (
            <div id="eq-spot-missing" className="md:col-span-6 p-2 text-xs bg-warn-tint border border-warn-line rounded text-warn" role="alert" data-testid="eq-spot-missing">
              <div>{missingSpotMessage(spotMissing.underlying, spotMissing.quoteDate)}</div>
              {spotMissing.detail && <div className="mt-1 font-mono text-[10px] text-warn">option_quotes_invalid: {spotMissing.detail}</div>}
            </div>
          )}
          <div className="md:col-span-6">
            <button type="button" className={formStyles.primaryButton} onClick={() => void loadTable()} disabled={busy || !underlying || !quoteDate || !root} data-testid="eq-load-sheet">
              {busy ? 'Loading…' : 'Load sheet'}
            </button>
          </div>
        </div>
      )}

      {mode === 'paste' && (
        <div className="space-y-2">
          <textarea
            className={`${inputClass} font-mono text-[11px] h-32`}
            value={pasteText}
            onChange={(e) => {
              setPasteText(e.target.value);
              setPasteFromFile(false);
            }}
            placeholder="CSV with vendor EOD columns (expiration, strike, option_type, bid_eod, ask_eod, …) or the engine JSON sheet {id, underlying_id, option_style, quotes:[…]}"
            data-testid="eq-paste"
          />
          <div className="grid grid-cols-2 md:grid-cols-6 gap-3 items-end">
            <div>
              <label className={labelClass}>File</label>
              <input type="file" accept=".csv,.json,.txt" className="text-xs" onChange={(e) => void onFile(e.target.files?.[0])} data-testid="eq-paste-file" />
            </div>
            <div>
              <label className={labelClass}>Quote date (as of)</label>
              <input type="date" className={inputClass} value={pasteDate} onChange={(e) => setPasteDate(e.target.value)} data-testid="eq-paste-date" />
            </div>
            <div>
              <label className={labelClass}>Spot</label>
              <input className={inputClass} value={spot} onChange={(e) => setSpot(e.target.value)} placeholder="required for JSON" data-testid="eq-paste-spot" />
            </div>
            <div>
              <label className={labelClass}>Root (CSV)</label>
              <input className={inputClass} value={pasteRoot} onChange={(e) => setPasteRoot(e.target.value)} placeholder="if several" />
            </div>
            <div>
              <label className={labelClass}>Min days to expiry</label>
              <input className={inputClass} value={minDays} onChange={(e) => setMinDays(e.target.value)} placeholder="all" />
            </div>
            <div>
              <button type="button" className={formStyles.primaryButton} onClick={() => void loadPaste()} disabled={busy} data-testid="eq-parse-sheet">
                {busy ? 'Reading…' : 'Read sheet'}
              </button>
            </div>
          </div>
          {pasted && !pasted.licensed && (
            <div className="flex flex-wrap items-end gap-3 pt-2 border-t border-line-subtle" data-testid="eq-save-sheet-row">
              <div className="min-w-[280px]">
                <label className={labelClass}>Sheet name</label>
                <input
                  className={inputClass}
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  placeholder={`${pasted.sheet.underlying_id} ${pasted.as_of_date}`}
                  data-testid="eq-save-sheet-name"
                />
              </div>
              <button type="button" className={formStyles.primaryButton} onClick={() => void savePasted()} disabled={saving} data-testid="eq-save-sheet">
                {saving ? 'Saving…' : 'Save as sheet'}
              </button>
              <span className="text-[11px] text-fg-muted">
                Read, not saved yet: save it to reuse it later and find it in Market Data → Option sheets.
              </span>
            </div>
          )}
        </div>
      )}

      <ErrorBox envelope={error} message={message} />

      {data && summary && (
        <div className="space-y-2" data-testid="eq-sheet-summary">
          <div className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
            <LicenceChip licensed={data.licensed} source={data.source.source} license={data.source.license} kind={sheetKindOf(loaded?.selection, data)} edited={loaded?.selection.kind === 'edited'} />
            {loaded?.selection.kind === 'entity' && <span>sheet <b data-testid="eq-sheet-name">{loaded.selection.name}</b></span>}
            <span>underlying <b>{data.sheet.underlying_id}</b></span>
            <span>as of <b>{data.as_of_date}</b></span>
            <span>spot <b data-testid="eq-spot">{fmt(data.spot.value, 2)}</b> (<span data-testid="eq-spot-from">spot from: {spotFromLabel(data.source.spot_from)}</span>)</span>
            <span><b data-testid="eq-lines">{summary.lines}</b> lines</span>
            <span><b>{summary.expiries.length}</b> expiries</span>
            <span>strikes {fmt(summary.strikeMin, 0)}–{fmt(summary.strikeMax, 0)}</span>
            <span>{summary.twoSided} two-sided</span>
            {data.source.root_used && <span>root {data.source.root_used}</span>}
            {data.source.snapshot && <span>snapshot {data.source.snapshot}</span>}
          </div>
          <details className="text-xs">
            <summary className="cursor-pointer text-fg-secondary">Expiries ({overview.length})</summary>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-x-4 mt-1">
              {overview.map((e) => (
                <span key={e.expiry} className="tabular-nums">{e.expiry}: {e.lines} lines, {fmt(e.strikeMin, 0)}–{fmt(e.strikeMax, 0)}</span>
              ))}
            </div>
          </details>
          <div className="grid grid-cols-3 gap-2 max-w-xl">
            <select className={inputClass} value={filterExpiry} onChange={(e) => setFilterExpiry(e.target.value)} aria-label="Filter expiry">
              <option value="">All expiries</option>
              {summary.expiries.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            <input className={inputClass} value={filterKMin} onChange={(e) => setFilterKMin(e.target.value)} placeholder="strike ≥" aria-label="Strike min" />
            <input className={inputClass} value={filterKMax} onChange={(e) => setFilterKMax(e.target.value)} placeholder="strike ≤" aria-label="Strike max" />
          </div>
          <VirtualTable rows={rows} columns={QUOTE_COLUMNS} height={260} testId="eq-quotes-table" />
        </div>
      )}
    </StepCard>
  );
}
