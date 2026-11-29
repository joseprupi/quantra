// Data and backup: what you saved on this server, a full backup file,
// restoring one, and deleting everything.
import { useEffect, useRef, useState } from 'react';
import PageShell from '../components/ui/PageShell';
import Button from '../components/ui/Button';
import ErrorBanner from '../components/ui/ErrorBanner';
import Modal from '../components/ui/Modal';
import Notice from '../components/ui/Notice';
import { clearBrowserQuoteBooks } from '../lib/storage/quoteBook';
import {
  BACKUP_SECTIONS,
  SECTION_LABEL,
  buildBackup,
  importBackup,
  reportTotals,
  type ExportData,
  type ImportReport,
} from '../lib/storage/backup';
import { clearAllServerEntities, type ClearAllReport } from '../lib/storage/clearAll';
import { DataOverviewStats, loadDataOverviewStats } from '../lib/storage/dataOverview';
import { downloadJson } from '../lib/api/optionSheets';
import { localIsoDate } from '../lib/time';
import { useShowTechnicalDetails } from '../lib/portfolio/technicalDetails';

const ROWS: Array<[keyof DataOverviewStats, string]> = [
  ['indices', 'Indices'],
  ['curves', 'Curves'],
  ['curveSets', 'Curve sets'],
  ['creditCurves', 'Credit curves'],
  ['volSurfaces', 'Vol surfaces'],
  ['swaptionModels', 'Swaption models'],
  ['optionSheets', 'Option sheets'],
  ['commodityCurves', 'Commodity curves'],
  ['spotPrices', 'Spot prices'],
  ['swaps', 'IR swaps'],
  ['swaptions', 'Swaptions'],
  ['inflationSwaps', 'Inflation swaps'],
  ['cds', 'CDS'],
  ['equityOptions', 'Equity options'],
  ['fixedBonds', 'Fixed-rate bonds'],
  ['floatingBonds', 'Floating-rate bonds'],
  ['commoditySwaps', 'Commodity swaps'],
];

const CARD = 'rounded-xl border border-line bg-surface-raised p-6';

export default function Settings() {
  const [stats, setStats] = useState<DataOverviewStats | null>(null);
  const [statsError, setStatsError] = useState<unknown>(null);
  const [busy, setBusy] = useState<'export' | 'import' | 'clear' | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<{ title: string; error: unknown } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const [clearReport, setClearReport] = useState<ClearAllReport | null>(null);
  const [pendingImport, setPendingImport] = useState<{ file: File; data: ExportData } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearText, setClearText] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function loadStats() {
    try {
      setStats(await loadDataOverviewStats());
      setStatsError(null);
    } catch (err) {
      setStatsError(err);
    }
  }

  useEffect(() => {
    void loadStats();
  }, []);

  const resetMessages = () => {
    setError(null);
    setNotice(null);
    setImportReport(null);
    setClearReport(null);
  };

  async function handleExport() {
    resetMessages();
    setBusy('export');
    try {
      const data = await buildBackup(p =>
        setProgress(`Reading ${p.table.replace('/v1/', '')}: ${p.done.toLocaleString('en-US')}${p.total !== null ? ` of ${p.total.toLocaleString('en-US')}` : ''} rows`),
      );
      downloadJson(`quantra-backup-${localIsoDate()}.json`, data);
      const parts = BACKUP_SECTIONS.map(s => [s, (data[s] as unknown[] | undefined)?.length ?? 0] as const)
        .filter(([, n]) => n > 0)
        .map(([s, n]) => `${n} ${SECTION_LABEL[s]}`);
      setNotice(`Downloaded a backup with ${parts.length ? parts.join(', ') : 'nothing in it (no saved entities)'}.`);
    } catch (err) {
      setError({ title: 'Could not build the backup', error: err });
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  async function pickImportFile(file: File) {
    resetMessages();
    try {
      const data = JSON.parse(await file.text()) as ExportData;
      if (!data || typeof data !== 'object' || !('exportedAt' in data || 'curves' in data)) {
        throw new Error('This file is not a Quantra backup (no "exportedAt" or "curves").');
      }
      setPendingImport({ file, data });
    } catch (err) {
      setError({ title: `Could not read ${file.name}`, error: err instanceof SyntaxError ? new Error('The file is not valid JSON.') : err });
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function runImport() {
    if (!pendingImport) return;
    const { data } = pendingImport;
    setPendingImport(null);
    setBusy('import');
    try {
      const report = await importBackup(data);
      setImportReport(report);
      await loadStats();
    } catch (err) {
      setError({ title: 'Import stopped', error: err });
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  async function runClear() {
    setConfirmClear(false);
    setClearText('');
    resetMessages();
    setBusy('clear');
    try {
      const report = await clearAllServerEntities(p =>
        setProgress(`Deleting ${p.label}: ${p.done.toLocaleString('en-US')} of ${p.total.toLocaleString('en-US')}`),
      );
      clearBrowserQuoteBooks();
      setClearReport(report);
      await loadStats();
    } catch (err) {
      setError({ title: 'Could not delete everything', error: err });
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  const pendingCounts = pendingImport
    ? BACKUP_SECTIONS.map(s => [s, (pendingImport.data[s] as unknown[] | undefined)?.length ?? 0] as const).filter(([, n]) => n > 0)
    : [];
  const totals = importReport ? reportTotals(importReport) : null;

  return (
    <PageShell title="Data and backup">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-fg">Data and backup</h1>
        <p className="mt-1 text-sm text-fg-muted">What you saved on this server, a backup file of all of it, and restoring or deleting it.</p>
      </div>

      <DisplaySettings />

      {error ? <ErrorBanner error={error.error} title={error.title} onDismiss={() => setError(null)} /> : null}
      {notice ? (
        <Notice onDismiss={() => setNotice(null)} testId="settings-notice">
          {notice}
        </Notice>
      ) : null}
      {importReport && totals ? (
        <div className={`mb-4 rounded-lg border px-4 py-3 text-sm ${totals.failed ? 'border-warn-line bg-warn-tint text-warn' : 'border-ok-line bg-ok-tint text-ok'}`} role="status" data-testid="import-report">
          <p className="font-medium">
            Import finished: {totals.created} created, {totals.present} already present (kept as they are)
            {totals.failed ? `, ${totals.failed} could not be created` : ''}.
          </p>
          <ul className="mt-2 grid grid-cols-1 gap-x-6 sm:grid-cols-2">
            {BACKUP_SECTIONS.filter(s => {
              const r = importReport.sections[s];
              return r.created + r.present + r.failed > 0;
            }).map(s => {
              const r = importReport.sections[s];
              return (
                <li key={s} className="text-fg-secondary">
                  {SECTION_LABEL[s]}: {r.created} created, {r.present} present{r.failed ? `, ${r.failed} failed` : ''}
                </li>
              );
            })}
          </ul>
          {importReport.problems.length > 0 ? (
            <ul className="mt-2 list-disc pl-5">
              {importReport.problems.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {clearReport ? (
        <div className={`mb-4 rounded-lg border px-4 py-3 text-sm ${clearReport.problems.length ? 'border-warn-line bg-warn-tint text-warn' : 'border-ok-line bg-ok-tint text-ok'}`} role="status" data-testid="clear-report">
          <p className="font-medium">
            Deleted{' '}
            {Object.entries(clearReport.deleted)
              .filter(([, n]) => n > 0)
              .map(([label, n]) => `${n} ${label}`)
              .join(', ') || 'nothing (there was nothing saved)'}
            .
          </p>
          {clearReport.problems.length > 0 ? (
            <ul className="mt-2 list-disc pl-5">
              {clearReport.problems.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <section className={`${CARD} mb-6`}>
        <h2 className="mb-1 text-lg font-semibold text-fg">What is saved</h2>
        <p className="mb-4 text-sm text-fg-muted">Entities you saved on this server. Market-data series are shared data and are listed in the Quote Book.</p>
        {statsError ? <ErrorBanner error={statsError} title="Could not count your entities" /> : null}
        {stats ? (
          <table className="w-full max-w-md text-sm" data-testid="data-overview">
            <tbody>
              {ROWS.map(([key, label]) => (
                <tr key={key} className="border-b border-line-subtle">
                  <td className="py-1.5 text-fg-secondary">{label}</td>
                  <td className="py-1.5 text-right tabular-nums text-fg">{stats[key]}</td>
                </tr>
              ))}
              <tr>
                <td className="py-1.5 font-medium text-fg">Total</td>
                <td className="py-1.5 text-right font-medium tabular-nums text-fg">{stats.total}</td>
              </tr>
            </tbody>
          </table>
        ) : !statsError ? (
          <p className="text-sm text-fg-muted">Counting…</p>
        ) : null}
      </section>

      <section className={`${CARD} mb-6`}>
        <h2 className="mb-4 text-lg font-semibold text-fg">Backup</h2>
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg bg-surface-sunken p-4">
            <div>
              <p className="font-medium text-fg">Download a backup</p>
              <p className="text-sm text-fg-muted">
                One JSON file with every entity listed above, option sheets with their quotes included. Market-data series and values are not included.
              </p>
            </div>
            <div className="flex flex-col items-end gap-1">
              <Button variant="primary" onClick={() => void handleExport()} disabled={busy !== null} data-testid="backup-export">
                {busy === 'export' ? 'Preparing…' : 'Download backup'}
              </Button>
              {busy === 'export' && progress ? (
                <span className="text-xs text-fg-muted" role="status" data-testid="backup-progress">
                  {progress}
                </span>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg bg-surface-sunken p-4">
            <div>
              <p className="font-medium text-fg">Restore a backup</p>
              <p className="text-sm text-fg-muted">
                Adds what the file has and this workspace does not. Nothing is deleted or overwritten: an entity with the same name (or id) is kept as it is.
              </p>
            </div>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={e => e.target.files?.[0] && void pickImportFile(e.target.files[0])}
                className="hidden"
                id="import-file"
                data-testid="backup-import-input"
              />
              <label htmlFor="import-file" className={`inline-flex cursor-pointer items-center rounded-lg border border-line-strong bg-surface-raised px-3.5 py-2 text-sm font-medium text-fg-secondary hover:bg-surface-hover hover:text-fg ${busy ? 'pointer-events-none opacity-50' : ''}`}>
                {busy === 'import' ? 'Restoring…' : 'Choose a backup file'}
              </label>
            </div>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-error-line bg-surface-raised p-6">
        <h2 className="mb-4 text-lg font-semibold text-error">Delete everything</h2>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p className="max-w-xl text-sm text-fg-secondary">
            Deletes every entity you saved on this server (all of the list above), including the seeded examples. Deleted entities can be restored through the API; this page has no undo. Download a backup first.
          </p>
          <div className="flex flex-col items-end gap-1">
            <Button variant="danger" onClick={() => setConfirmClear(true)} disabled={busy !== null} data-testid="clear-all">
              {busy === 'clear' ? 'Deleting…' : 'Delete everything…'}
            </Button>
            {busy === 'clear' && progress ? (
              <span className="text-xs text-fg-muted" role="status" data-testid="clear-progress">
                {progress}
              </span>
            ) : null}
          </div>
        </div>
      </section>

      <p className="mt-6 text-center text-xs text-fg-muted">Portal version {__APP_VERSION__}</p>

      {pendingImport ? (
        <Modal
          title="Restore this backup?"
          onClose={() => setPendingImport(null)}
          testId="import-confirm"
          footer={
            <>
              <Button onClick={() => setPendingImport(null)}>Cancel</Button>
              <Button variant="primary" onClick={() => void runImport()} data-testid="import-confirm-go">
                Restore
              </Button>
            </>
          }
        >
          <p>
            <span className="font-medium text-fg">{pendingImport.file.name}</span>
            {pendingImport.data.exportedAt ? `, made ${pendingImport.data.exportedAt.slice(0, 10)}` : ''}, contains{' '}
            {pendingCounts.length ? pendingCounts.map(([s, n]) => `${n} ${SECTION_LABEL[s]}`).join(', ') : 'no entities'}.
          </p>
          <p className="mt-2">What is missing here is created. Nothing is deleted or overwritten; entities with the same name (or id) are kept as they are.</p>
        </Modal>
      ) : null}
      {confirmClear ? (
        <Modal
          title="Delete everything?"
          onClose={() => {
            setConfirmClear(false);
            setClearText('');
          }}
          testId="clear-confirm"
          footer={
            <>
              <Button
                onClick={() => {
                  setConfirmClear(false);
                  setClearText('');
                }}
              >
                Cancel
              </Button>
              <Button variant="danger" disabled={clearText !== 'DELETE'} onClick={() => void runClear()} data-testid="clear-confirm-go">
                Delete everything
              </Button>
            </>
          }
        >
          <p>Every curve, curve set, index, credit curve, vol surface, model, option sheet and trade you saved will be deleted.</p>
          <label className="mt-3 block text-xs font-medium text-fg-muted" htmlFor="clear-confirm-text">
            Type DELETE to confirm
          </label>
          <input
            id="clear-confirm-text"
            value={clearText}
            onChange={e => setClearText(e.target.value)}
            className="mt-1 w-full rounded-lg border border-line-strong bg-surface-sunken px-3 py-2 text-sm text-fg focus:border-accent focus:outline-none"
            autoComplete="off"
          />
        </Modal>
      ) : null}
    </PageShell>
  );
}

/** Per-browser display preferences. */
function DisplaySettings() {
  const [technical, setTechnical] = useShowTechnicalDetails();
  return (
    <section className={`${CARD} mb-6`} data-testid="settings-display">
      <h2 className="mb-4 text-lg font-semibold text-fg">Display</h2>
      <label className="flex items-start gap-3 text-sm text-fg">
        <input
          type="checkbox"
          className="mt-1"
          checked={technical}
          onChange={e => setTechnical(e.target.checked)}
          data-testid="settings-technical-details"
        />
        <span>
          <span className="font-medium">Show technical details</span>
          <span className="block text-fg-muted">
            Adds a Diagnostics tab to run pages and a Diagnostics section to books: how a run was executed (timings, engine requests, prepared trade data), maintenance runs,
            and error codes. Off by default; remembered in this browser only.
          </span>
        </span>
      </label>
    </section>
  );
}
