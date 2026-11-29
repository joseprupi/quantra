// One option sheet: provenance, curves (links), filter, lines per expiry, the first
// 20 lines; Open in Vol Workbench, Rename, Download JSON, History, Delete.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import HistoryPanel from '../../../components/products/HistoryPanel';
import OptionSheetKindBadge from '../../../components/ui/OptionSheetKindBadge';
import { formStyles } from '../../../components/ui/formStyles';
import {
  OPTION_SHEETS_PATH,
  citationUrl,
  deleteOptionSheet,
  downloadJson,
  exportOptionSheet,
  getOptionSheet,
  linesPerExpiry,
  patchOptionSheet,
  sheetFileName,
  sheetQuotes,
  type OptionSheetFull,
  type OptionSheetSummary,
} from '../../../lib/api/optionSheets';
import type { ApiErrorEnvelope } from '../../../lib/api/types';
import { CurveRefLink, useCurvesById } from './curveRefs';
import { fmtDateTime, fmtNum } from './format';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import ErrorBanner from '../../../components/ui/ErrorBanner';

const FIRST_LINES = 20;

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[140px_1fr] gap-2 py-1 text-xs">
      <span className="text-fg-muted">{label}</span>
      <span className="text-fg break-words">{children}</span>
    </div>
  );
}

function Section({ title, children, testId }: { title: string; children: React.ReactNode; testId?: string }) {
  return (
    <section className="border-t border-line-subtle pt-3 mt-3" data-testid={testId}>
      <h3 className="text-xs font-semibold text-fg-secondary uppercase tracking-wider mb-1">{title}</h3>
      {children}
    </section>
  );
}

export default function OptionSheetDrawer({
  id,
  summary,
  onClose,
  onChanged,
  onDeleted,
}: {
  id: string;
  summary?: OptionSheetSummary;
  onClose: () => void;
  onChanged: () => void;
  onDeleted: (name: string) => void;
}) {
  const [full, setFull] = useState<OptionSheetFull | null>(null);
  const [error, setError] = useState<ApiErrorEnvelope | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const curves = useCurvesById();
  useEscapeKey(onClose, !confirmDelete);

  useEffect(() => {
    let cancelled = false;
    setFull(null);
    setError(null);
    void getOptionSheet(id).then((res) => {
      if (cancelled) return;
      if (!res.ok) setError(res.envelope);
      else setFull(res.data);
    });
    return () => {
      cancelled = true;
    };
  }, [id, refreshKey]);

  const meta: OptionSheetSummary | undefined = full ?? summary;
  const quotes = useMemo(() => (full ? sheetQuotes(full.sheet) : []), [full]);
  const perExpiry = useMemo(() => linesPerExpiry(quotes), [quotes]);

  const rename = async () => {
    const n = name.trim();
    if (!n || !meta) return;
    setBusy(true);
    setError(null);
    const res = await patchOptionSheet(id, { name: n });
    setBusy(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    setRenaming(false);
    setRefreshKey((k) => k + 1);
    onChanged();
  };

  const download = async () => {
    if (!meta) return;
    setBusy(true);
    setError(null);
    const res = await exportOptionSheet(id);
    setBusy(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    downloadJson(sheetFileName(meta.name), res.data);
  };

  const remove = async () => {
    if (!meta) return;
    setBusy(true);
    setError(null);
    const res = await deleteOptionSheet(id);
    setBusy(false);
    if (!res.ok) {
      setError(res.envelope);
      return;
    }
    onDeleted(meta.name);
  };

  const prov = meta?.provenance;
  const url = citationUrl(prov?.citation);
  const filter = meta?.filter;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" role="dialog" aria-modal="true" aria-label="Option sheet" onClick={onClose}>
      <aside
        className="w-full max-w-2xl h-full bg-surface-raised border-l border-line overflow-y-auto p-5"
        onClick={(e) => e.stopPropagation()}
        data-testid="os-drawer"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            {renaming ? (
              <div className="flex items-center gap-2">
                <input className={`${formStyles.input} w-72`} value={name} onChange={(e) => setName(e.target.value)} aria-label="Sheet name" data-testid="os-rename-input" />
                <button type="button" className={formStyles.primaryButton} disabled={busy || !name.trim()} onClick={() => void rename()} data-testid="os-rename-save">Save</button>
                <button type="button" className={formStyles.secondaryButton} onClick={() => setRenaming(false)}>Cancel</button>
              </div>
            ) : (
              <h2 className="text-lg font-semibold text-fg truncate" data-testid="os-drawer-name">{meta?.name ?? '…'}</h2>
            )}
            {meta && (
              <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-fg-muted">
                <OptionSheetKindBadge kind={meta.kind} />
                <span className="font-mono">{meta.underlying_id}</span>
                <span>as of {meta.as_of_date}</span>
                {meta.version !== undefined && <span>v{meta.version}</span>}
              </div>
            )}
          </div>
          <button type="button" onClick={onClose} className="text-fg-muted hover:text-fg text-xl leading-none" aria-label="Close">×</button>
        </div>

        {meta && (
          <div className="flex flex-wrap gap-2 mt-4">
            <Link
              to={meta.kind === 'swaption_cube' ? `/vol-workbench?sheet=${encodeURIComponent(id)}` : `/vol-workbench?area=equity&sheet=${encodeURIComponent(id)}`}
              className={formStyles.primaryButton}
              data-testid="os-open-workbench"
            >
              Open in Vol Workbench
            </Link>
            <button type="button" className={formStyles.secondaryButton} onClick={() => { setName(meta.name); setRenaming(true); }} data-testid="os-rename">Rename</button>
            <button type="button" className={formStyles.secondaryButton} onClick={() => void download()} disabled={busy} data-testid="os-download">Download JSON</button>
            <button type="button" className="px-4 py-2 text-sm font-medium text-error bg-surface-raised border border-error-line rounded-lg hover:bg-error-tint" onClick={() => setConfirmDelete(true)} data-testid="os-delete">Delete</button>
          </div>
        )}
        {confirmDelete && meta && (
          <div className="mt-3 p-3 rounded-lg border border-error-line bg-error-tint text-sm text-error flex flex-wrap items-center gap-3" data-testid="os-delete-confirm">
            <span>Delete “{meta.name}”? You can restore it from the notice that follows.</span>
            <button type="button" className="px-3 py-1.5 text-sm font-medium text-white bg-error-solid rounded-lg hover:brightness-110" onClick={() => void remove()} disabled={busy} data-testid="os-delete-yes">Delete</button>
            <button type="button" className={formStyles.secondaryButton} onClick={() => setConfirmDelete(false)}>Cancel</button>
          </div>
        )}
        {error && (
          <div className="mt-3" data-testid="os-drawer-error">
            <ErrorBanner error={{ envelope: error }} thing="option sheet" onDismiss={() => setError(null)} />
          </div>
        )}

        {meta && (
          <>
            <Section title="Sheet">
              {meta.kind === 'swaption_cube' ? (
                <>
                  <Row label="Swap index">{meta.underlying_id}</Row>
                  <Row label="Currency">{meta.currency ?? 'USD'}</Row>
                  <Row label="Quoted nodes">{meta.lines.toLocaleString('en-US')}</Row>
                  <Row label="Expiries">{meta.expiries}</Row>
                  <Row label="Strikes (spread from ATM)">{fmtNum(meta.strike_min * 1e4, 0)} – {fmtNum(meta.strike_max * 1e4, 0)} bp</Row>
                </>
              ) : (
                <>
                  <Row label="Spot">{fmtNum(meta.spot, 2)}{meta.spot_from ? <span className="text-fg-muted"> (from {meta.spot_from})</span> : null}</Row>
                  <Row label="Currency">{meta.currency ?? 'USD'}</Row>
                  <Row label="Lines">{meta.lines.toLocaleString('en-US')}</Row>
                  <Row label="Expiries">{meta.expiries}</Row>
                  <Row label="Strikes">{fmtNum(meta.strike_min, 2)} – {fmtNum(meta.strike_max, 2)}</Row>
                </>
              )}
              <Row label="Created">{fmtDateTime(meta.created_at)}</Row>
              <Row label="Updated">{fmtDateTime(meta.updated_at)}</Row>
            </Section>
            <Section title="Provenance" testId="os-provenance">
              <Row label="Source">{prov?.source ?? '—'}</Row>
              <Row label="Licence">{prov?.license ?? '—'}</Row>
              {prov?.citation && (
                <Row label="Citation">
                  {url ? (
                    <a href={url} target="_blank" rel="noreferrer noopener" className="text-accent hover:underline" data-testid="os-citation">{prov.citation}</a>
                  ) : (
                    prov.citation
                  )}
                </Row>
              )}
              {prov?.generator && <Row label="Generator">{prov.generator}</Row>}
              {prov?.model && <Row label="Model">{prov.model}</Row>}
              {prov?.regime && <Row label="Regime">{prov.regime}</Row>}
              {prov?.seed !== undefined && prov?.seed !== null && <Row label="Seed">{prov.seed}</Row>}
              {prov?.parameters && Object.keys(prov.parameters).length > 0 && (
                <Row label="Parameters">
                  <span className="font-mono">{Object.entries(prov.parameters).map(([k, v]) => `${k} ${String(v)}`).join(' · ')}</span>
                </Row>
              )}
              {prov?.note && <Row label="Note">{prov.note}</Row>}
            </Section>
            <Section title="Curves and filter" testId="os-curves">
              <Row label="Discounting curve">
                <CurveRefLink id={meta.discount_curve_id} curves={curves} none="none referenced" testId="os-discount-curve" />
              </Row>
              <Row label="Dividend curve">
                <CurveRefLink id={meta.dividend_curve_id} curves={curves} none="none (implied from the quotes)" testId="os-dividend-curve" />
              </Row>
              <Row label="Max relative spread">{filter?.max_relative_spread ?? 'engine default'}</Row>
              <Row label="Min quotes / expiry">{filter?.min_quotes_per_expiry ?? 'engine default'}</Row>
            </Section>
          </>
        )}

        <Section title={`Lines per expiry${perExpiry.length ? ` (${perExpiry.length})` : ''}`} testId="os-expiries">
          {!full && !error && <div className="text-xs text-fg-disabled">Loading…</div>}
          {full && (
            <div className="grid grid-cols-3 gap-x-4 text-xs tabular-nums max-h-48 overflow-y-auto">
              {perExpiry.map((e) => <span key={e.expiry}>{e.expiry}: {e.lines}</span>)}
            </div>
          )}
        </Section>

        {full && quotes.length > 0 && (
          <Section title={`First ${Math.min(FIRST_LINES, quotes.length)} lines`} testId="os-first-lines">
            <div className="overflow-x-auto">
              <table className="w-full text-xs tabular-nums">
                <thead>
                  <tr className="text-fg-muted border-b border-line">
                    <th className="text-left py-1 pr-2">Expiry</th>
                    <th className="text-right py-1 px-2">Strike</th>
                    <th className="text-right py-1 px-2">Call bid</th>
                    <th className="text-right py-1 px-2">Call ask</th>
                    <th className="text-right py-1 px-2">Put bid</th>
                    <th className="text-right py-1 pl-2">Put ask</th>
                  </tr>
                </thead>
                <tbody>
                  {quotes.slice(0, FIRST_LINES).map((q, i) => (
                    <tr key={i} className="border-b border-line-subtle">
                      <td className="py-1 pr-2">{q.expiry}</td>
                      <td className="text-right py-1 px-2">{fmtNum(q.strike, 2)}</td>
                      <td className="text-right py-1 px-2">{fmtNum(q.call_bid, 2)}</td>
                      <td className="text-right py-1 px-2">{fmtNum(q.call_ask, 2)}</td>
                      <td className="text-right py-1 px-2">{fmtNum(q.put_bid, 2)}</td>
                      <td className="text-right py-1 pl-2">{fmtNum(q.put_ask, 2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        )}

        <div className="mt-4">
          <HistoryPanel
            entityPath={OPTION_SHEETS_PATH}
            entityId={id}
            restoreKeys={['name', 'filter', 'discount_curve_id', 'dividend_curve_id']}
            refreshKey={refreshKey}
            onRestored={() => {
              setRefreshKey((k) => k + 1);
              onChanged();
            }}
          />
        </div>
      </aside>
    </div>
  );
}
