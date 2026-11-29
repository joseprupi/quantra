// Market Data → Import — load user-supplied quotes into the
// shared md.* catalog via the orchestrator's POST /v1/market-data/import.
//
// Two modes on ONE endpoint:
//   • Manual entry — an editable table of rows → JSON batch (source="manual").
//   • CSV upload — a `.csv` file part → multipart (source="csv").
//
// Per-row failures come back SOFT in the report's `errors[]` with HTTP 200, so
// a 200 is NOT treated as total success — we always render the per-row report.
// Hard failures (structured envelope) render as an error banner keyed on `code`.
//
// Honesty: imported quotes are USER-SUPPLIED and provenance-tagged
// (`source` = manual/csv), sitting alongside the real public market-data feeds
// (Bank of England, US Treasury, FRED, ECB).
import ErrorBanner from '../../components/ui/ErrorBanner';
import { ApiError } from '../../lib/api/apiError';
import { useState, useMemo, useEffect } from 'react';
import { Link } from 'react-router-dom';
import PageShell from '../../components/ui/PageShell';
import { useAsOfDate } from '../../hooks/useAsOfDate';
import {
  importMarketDataJson,
  importMarketDataCsv,
  listSeries,
  type MarketDataImportQuote,
  type MarketDataImportReport,
} from '../../lib/api/orchestrator';
import type { ApiErrorEnvelope } from '../../lib/api/types';
import NumberField from '../../components/ui/NumberField';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface ManualRow {
  canonical_id: string;
  as_of: string;
  /** Stored value (decimal for rate series). */
  value: number | null;
  source: string;
}

/** What the manual form needs to know about a series. */
interface SeriesInfo {
  id: string;
  /** Rates are typed in percent and stored as decimals. */
  rate: boolean;
  units: string;
}

function emptyRow(asOf: string): ManualRow {
  return { canonical_id: '', as_of: asOf, value: null, source: '' };
}

function isBlankRow(row: ManualRow): boolean {
  return !row.canonical_id && row.value === null && !row.source.trim();
}

interface RowValidation {
  ok: boolean;
  reason?: string;
}

function validateManualRow(row: ManualRow): RowValidation {
  if (!row.canonical_id.trim()) return { ok: false, reason: 'canonical_id is required' };
  if (!ISO_DATE.test(row.as_of.trim())) return { ok: false, reason: 'as_of must be YYYY-MM-DD' };
  if (row.value === null || !Number.isFinite(row.value)) return { ok: false, reason: 'a value is required' };
  return { ok: true };
}

export default function MarketDataImport() {
  const { asOfDate } = useAsOfDate();
  const [tab, setTab] = useState<'manual' | 'csv'>('manual');

  // Shared result state (whichever mode last submitted).
  const [report, setReport] = useState<MarketDataImportReport | null>(null);
  const [hardError, setHardError] = useState<ApiErrorEnvelope | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Existing series — the canonical_id dropdown source for manual entry. Import
  // now rejects unknown series, so the manual form steers the user to pick
  // one that exists (defined via the Quote Book's series manager).
  const [seriesInfo, setSeriesInfo] = useState<SeriesInfo[]>([]);
  useEffect(() => {
    let cancelled = false;
    void listSeries().then((result) => {
      if (cancelled || !result.ok) return;
      setSeriesInfo(
        result.data.series
          .map((s) => ({
            id: s.canonical_id,
            units: s.units ?? '',
            rate: s.units === 'decimal_rate' || /RATE|YIELD/i.test(s.field ?? ''),
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  function resetResult() {
    setReport(null);
    setHardError(null);
  }

  return (
    <PageShell title="Import market data">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-semibold text-fg">Import market data</h1>
            <p className="text-fg-muted mt-1">
              Load your own quotes into the shared catalog — manual rows or a CSV upload. Imported
              values are <span className="font-medium text-fg-secondary">user-supplied</span> and
              tagged by source, alongside the real public market-data feeds.
            </p>
          </div>
          <span className="px-3 py-1.5 text-xs font-medium text-accent bg-surface-sunken border border-line rounded-lg whitespace-nowrap">
            Writes md.*
          </span>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 mb-4 border-b border-line">
          <button
            onClick={() => setTab('manual')}
            className={`px-4 py-2 text-sm font-medium -mb-px border-b-2 transition-colors ${
              tab === 'manual'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'
            }`}
          >
            Manual entry
          </button>
          <button
            onClick={() => setTab('csv')}
            className={`px-4 py-2 text-sm font-medium -mb-px border-b-2 transition-colors ${
              tab === 'csv'
                ? 'border-accent text-accent'
                : 'border-transparent text-fg-muted hover:text-fg'
            }`}
          >
            CSV upload
          </button>
        </div>

        {tab === 'manual' ? (
          <ManualEntry
            defaultAsOf={asOfDate}
            series={seriesInfo}
            submitting={submitting}
            setSubmitting={setSubmitting}
            onResult={(rep, err) => {
              setReport(rep);
              setHardError(err);
            }}
            onReset={resetResult}
          />
        ) : (
          <CsvUpload
            submitting={submitting}
            setSubmitting={setSubmitting}
            onResult={(rep, err) => {
              setReport(rep);
              setHardError(err);
            }}
            onReset={resetResult}
          />
        )}

        {/* Result region — shared across both tabs */}
        {hardError && <HardErrorBanner envelope={hardError} />}
        {report && <ImportReportView report={report} />}
    </PageShell>
  );
}

// ============================================================================
// Manual entry — editable rows → JSON batch
// ============================================================================
function ManualEntry({
  defaultAsOf,
  series,
  submitting,
  setSubmitting,
  onResult,
  onReset,
}: {
  defaultAsOf: string;
  series: SeriesInfo[];
  submitting: boolean;
  setSubmitting: (v: boolean) => void;
  onResult: (report: MarketDataImportReport | null, hardError: ApiErrorEnvelope | null) => void;
  onReset: () => void;
}) {
  const [rows, setRows] = useState<ManualRow[]>(() => [emptyRow(defaultAsOf)]);

  const seriesIds = useMemo(() => series.map((s) => s.id), [series]);
  const infoById = useMemo(() => new Map(series.map((s) => [s.id, s])), [series]);
  const validations = useMemo(() => rows.map(validateManualRow), [rows]);
  // Every row that has anything in it must be valid; blank rows are ignored.
  const filled = rows.map((r, i) => ({ r, v: validations[i] })).filter(({ r }) => !isBlankRow(r));
  const canSubmit = filled.length > 0 && filled.every(({ v }) => v.ok);
  const invalidCount = filled.filter(({ v }) => !v.ok).length;

  function updateRow(idx: number, patch: Partial<ManualRow>) {
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }
  function addRow() {
    setRows((prev) => [...prev, emptyRow(defaultAsOf)]);
  }
  function removeRow(idx: number) {
    setRows((prev) => (prev.length === 1 ? prev : prev.filter((_, i) => i !== idx)));
  }

  async function submit() {
    onReset();
    // Client validation gates the submit, but the SERVER report is the
    // authoritative result — we only send rows that pass the basic checks.
    if (!canSubmit) return;
    const quotes: MarketDataImportQuote[] = rows
      .filter((r) => !isBlankRow(r))
      .map((r) => {
        const q: MarketDataImportQuote = {
          canonical_id: r.canonical_id.trim(),
          as_of: r.as_of.trim(),
          value: r.value as number,
        };
        if (r.source.trim()) q.source = r.source.trim();
        return q;
      });
    if (quotes.length === 0) return;
    setSubmitting(true);
    try {
      const result = await importMarketDataJson(quotes);
      if (result.ok) onResult(result.data, null);
      else onResult(null, result.envelope);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="bg-surface-raised border border-line rounded-xl p-4">
      <div className="mb-3 text-xs text-fg-muted">
        {seriesIds.length === 0 ? (
          <>
            No series defined yet — import only accepts existing series.{' '}
            <Link to="/quote-book" className="font-medium text-accent hover:underline">
              Define a new series in the Quote Book first →
            </Link>
          </>
        ) : (
          <>
            Pick an existing series for each row. Need a new one?{' '}
            <Link to="/quote-book" className="font-medium text-accent hover:underline">
              Define it in the Quote Book first →
            </Link>
          </>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px]">
          <thead>
            <tr className="bg-surface">
              <th className="text-left px-3 py-2 text-xs font-semibold text-fg-muted uppercase tracking-wider">
                Canonical ID
              </th>
              <th className="text-left px-3 py-2 text-xs font-semibold text-fg-muted uppercase tracking-wider">
                As-Of
              </th>
              <th className="text-left px-3 py-2 text-xs font-semibold text-fg-muted uppercase tracking-wider">
                Value
              </th>
              <th className="text-left px-3 py-2 text-xs font-semibold text-fg-muted uppercase tracking-wider">
                Source <span className="normal-case font-normal text-fg-disabled">(optional)</span>
              </th>
              <th className="w-10" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => {
              const v = validations[idx];
              const touched = !isBlankRow(row);
              return (
                <tr key={idx} className="border-b border-line-subtle">
                  <td className="px-2 py-1.5">
                    <select
                      aria-label={`canonical_id row ${idx + 1}`}
                      value={row.canonical_id}
                      onChange={(e) => updateRow(idx, { canonical_id: e.target.value })}
                      className="w-full px-2 py-1 text-sm font-mono bg-surface-raised border border-line-strong rounded focus:outline-none focus:border-accent"
                    >
                      <option value="">Select a series…</option>
                      {seriesIds.map((id) => (
                        <option key={id} value={id}>{id}</option>
                      ))}
                    </select>
                  </td>
                  <td className="px-2 py-1.5">
                    <input
                      type="date"
                      aria-label={`as_of row ${idx + 1}`}
                      value={row.as_of}
                      onChange={(e) => updateRow(idx, { as_of: e.target.value })}
                      className="w-full px-2 py-1 text-sm border border-line-strong rounded focus:outline-none focus:border-accent"
                    />
                  </td>
                  <td className="px-2 py-1.5">
                    <NumberField
                      aria-label={`value row ${idx + 1}`}
                      value={row.value}
                      unit={infoById.get(row.canonical_id)?.rate ? '%' : ''}
                      onChange={(v) => updateRow(idx, { value: v })}
                      placeholder={infoById.get(row.canonical_id)?.rate ? '3.2' : ''}
                      size="sm"
                      warn={(v) =>
                        infoById.get(row.canonical_id)?.rate && Math.abs(v) > 0.5
                          ? `${(v * 100).toFixed(2)} % is unusual for a rate: check the scale.`
                          : null
                      }
                    />
                  </td>
                  <td className="px-2 py-1.5">
                    <input
                      aria-label={`source row ${idx + 1}`}
                      value={row.source}
                      onChange={(e) => updateRow(idx, { source: e.target.value })}
                      placeholder="manual"
                      className="w-full px-2 py-1 text-sm border border-line-strong rounded focus:outline-none focus:border-accent"
                    />
                  </td>
                  <td className="px-1 py-1.5 text-center align-middle">
                    <button
                      onClick={() => removeRow(idx)}
                      disabled={rows.length === 1}
                      aria-label={`remove row ${idx + 1}`}
                      className="text-fg-disabled hover:text-error disabled:opacity-30 disabled:cursor-not-allowed text-lg leading-none"
                      title="Remove row"
                    >
                      ×
                    </button>
                    {touched && !v.ok && (
                      <div className="text-[10px] text-error mt-0.5 whitespace-nowrap">{v.reason}</div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="flex items-center gap-3 mt-4">
        <button
          onClick={addRow}
          className="px-3 py-1.5 text-sm font-medium text-fg-secondary bg-surface-raised border border-line-strong rounded-lg hover:bg-surface-sunken"
        >
          + Add row
        </button>
        <button
          onClick={submit}
          disabled={!canSubmit || submitting}
          className="px-4 py-1.5 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover disabled:opacity-40 disabled:cursor-not-allowed ml-auto"
        >
          {submitting ? 'Importing…' : 'Import rows'}
        </button>
      </div>
      {invalidCount > 0 ? (
        <p className="mt-2 text-xs text-warn" role="status" data-testid="manual-invalid-rows">
          Fix or remove {invalidCount} row{invalidCount === 1 ? '' : 's'} with a problem before importing.
        </p>
      ) : null}
      <p className="mt-2 text-xs text-fg-muted">
        Rates are typed in percent (3.2 means 3.2 %) and stored as decimals (0.032). Other series are stored as typed.
      </p>
    </div>
  );
}

// ============================================================================
// CSV upload — file part → multipart
// ============================================================================
function CsvUpload({
  submitting,
  setSubmitting,
  onResult,
  onReset,
}: {
  submitting: boolean;
  setSubmitting: (v: boolean) => void;
  onResult: (report: MarketDataImportReport | null, hardError: ApiErrorEnvelope | null) => void;
  onReset: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [previewRows, setPreviewRows] = useState<string[]>([]);

  function onPick(f: File | null) {
    onReset();
    setFile(f);
    setPreviewRows([]);
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
      setPreviewRows(lines.slice(0, 5));
    };
    reader.readAsText(f);
  }

  async function submit() {
    if (!file) return;
    onReset();
    setSubmitting(true);
    try {
      const result = await importMarketDataCsv(file);
      if (result.ok) onResult(result.data, null);
      else onResult(null, result.envelope);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="bg-surface-raised border border-line rounded-xl p-4">
      <div className="mb-4 p-3 rounded-lg bg-surface-sunken border border-line text-sm text-fg-secondary">
        <div className="font-medium text-fg mb-1">Expected CSV columns</div>
        <code className="text-xs font-mono text-accent">
          canonical_id, as_of (YYYY-MM-DD), value[, source, meta_json]
        </code>
        <p className="text-xs text-fg-muted mt-1">
          A header row is optional (auto-detected). <code className="font-mono">source</code> and{' '}
          <code className="font-mono">meta_json</code> are optional per row. Values are stored as written:
          rates in decimals (0.0425 for 4.25 %), as the API expects.
        </p>
      </div>

      <input
        type="file"
        accept=".csv,text/csv"
        aria-label="CSV file"
        onChange={(e) => onPick(e.target.files?.[0] ?? null)}
        className="block w-full text-sm text-fg-secondary file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-line-strong file:text-sm file:font-medium file:bg-surface-raised file:text-fg-secondary hover:file:bg-surface-hover"
      />

      {previewRows.length > 0 && (
        <div className="mt-4">
          <div className="text-xs font-medium text-fg-muted mb-1">
            Preview — first {previewRows.length} line{previewRows.length === 1 ? '' : 's'}
          </div>
          <pre className="text-xs font-mono bg-surface border border-line rounded-lg p-3 overflow-x-auto text-fg-secondary">
            {previewRows.join('\n')}
          </pre>
        </div>
      )}

      <div className="flex mt-4">
        <button
          onClick={submit}
          disabled={!file || submitting}
          className="px-4 py-1.5 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover disabled:opacity-40 disabled:cursor-not-allowed ml-auto"
        >
          {submitting ? 'Uploading…' : 'Upload CSV'}
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// Result rendering — report (soft) + hard-error banner
// ============================================================================
function HardErrorBanner({ envelope }: { envelope: ApiErrorEnvelope }) {
  const status = envelope.code === 'unsupported_media_type' ? 415 : envelope.code === 'validation_error' ? 422 : 0;
  return (
    <div className="mt-6">
      <ErrorBanner error={new ApiError(envelope, status)} title="Import failed" />
    </div>
  );
}

function ImportReportView({ report }: { report: MarketDataImportReport }) {
  const allFailed = report.imported === 0 && (report.skipped > 0 || report.errors.length > 0);
  const partial = report.imported > 0 && report.errors.length > 0;
  const tone = allFailed
    ? { bg: 'bg-error-tint', border: 'border-error-line', text: 'text-error', label: 'No rows imported' }
    : partial
      ? { bg: 'bg-warn-tint', border: 'border-warn-line', text: 'text-warn', label: 'Partial import' }
      : { bg: 'bg-ok-tint', border: 'border-ok-line', text: 'text-ok', label: 'Import complete' };

  return (
    <div className={`mt-6 rounded-xl border ${tone.border} ${tone.bg} overflow-hidden`}>
      <div className="px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className={`text-sm font-semibold ${tone.text}`}>{tone.label}</span>
        <span className="text-sm text-fg-secondary">
          Imported <span className="font-semibold text-fg">{report.imported}</span>
        </span>
        <span className="text-sm text-fg-secondary">
          Skipped <span className="font-semibold text-fg">{report.skipped}</span>
        </span>
        <span className="text-xs text-fg-muted">
          source <code className="font-mono text-accent">{report.source}</code>
        </span>
        {report.imported > 0 && (
          <Link to="/quote-book" className="text-sm font-medium text-accent hover:underline ml-auto">
            View in Quote Book →
          </Link>
        )}
      </div>

      {report.errors.length > 0 && (
        <div className="bg-surface-raised border-t border-line">
          <table className="w-full">
            <thead>
              <tr className="bg-surface">
                <th className="text-left px-4 py-2 text-xs font-semibold text-fg-muted uppercase tracking-wider w-20">
                  Row
                </th>
                <th className="text-left px-4 py-2 text-xs font-semibold text-fg-muted uppercase tracking-wider">
                  Reason
                </th>
              </tr>
            </thead>
            <tbody>
              {report.errors.map((e, i) => (
                <tr key={i} className="border-b border-line-subtle">
                  <td className="px-4 py-2 text-sm font-mono text-fg-secondary">{e.row}</td>
                  <td className="px-4 py-2 text-sm text-error">{e.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
