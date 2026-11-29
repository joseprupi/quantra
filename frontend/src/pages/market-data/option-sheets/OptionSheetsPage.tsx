// Market Data → Option sheets: the saved option-quote sheets the Vol
// Workbench loads (`/v1/option-sheets`). List with search + kind filter, a
// detail drawer (provenance, curves, filter, expiries, first lines, actions),
// New sheet (upload / paste, or generate a synthetic sheet). When the licensed
// option-quote table answers (`/v1/option-quotes/underlyings` 200), one
// read-only row per (underlying, quote date) follows the saved sheets: no
// drawer, no edit / delete / download / history, only "Open in Vol Workbench"
// with that table selection preselected. 503 = nothing added.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import PageShell from '../../../components/ui/PageShell';
import OptionSheetKindBadge, { LICENSED_TABLE_KIND, OPTION_SHEET_KIND_LABEL } from '../../../components/ui/OptionSheetKindBadge';
import PanelPlaceholder from '../../../components/ui/PanelPlaceholder';
import { listAllOptionSheets, OPTION_SHEET_KINDS, restoreOptionSheet, type OptionSheetKind, type OptionSheetSummary } from '../../../lib/api/optionSheets';
import NewSheetModal from './NewSheetModal';
import { CurveRefLink, useCurvesById } from './curveRefs';
import OptionSheetDrawer from './OptionSheetDrawer';
import { fmtDateTime, fmtNum, matchesSearch } from './format';
import { fetchUnderlyings } from '../vol-workbench/equity/equityVolApi';
import { workbenchTableUrl } from '../vol-workbench/equity/quotesSource';
import type { UnderlyingsResponse } from '../vol-workbench/equity/types';

export const LICENSED_TABLE_SOURCE = 'option-quote table (licensed, internal use)';

/** A read-only row of the licensed option-quote table (one per underlying and quote date). */
export interface LicensedTableRow {
  key: string;
  underlying: string;
  underlyingId: string;
  quoteDate: string;
  roots: string[];
  lines: number | null;
  expiries: number | null;
  href: string;
}

export function licensedTableRows(catalog: UnderlyingsResponse): LicensedTableRow[] {
  const out: LicensedTableRow[] = [];
  for (const item of catalog.items) {
    for (const d of item.quote_dates) {
      const roots = d.roots ?? [];
      const sum = (f: (r: (typeof roots)[number]) => number | undefined) => {
        const vs = roots.map(f).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        return vs.length > 0 ? vs.reduce((a, b) => a + b, 0) : null;
      };
      out.push({
        key: `${item.underlying}|${d.quote_date}`,
        underlying: item.underlying,
        underlyingId: item.underlying_id,
        quoteDate: d.quote_date,
        roots: roots.map((r) => r.root),
        lines: sum((r) => r.rows),
        expiries: sum((r) => r.expiries),
        href: workbenchTableUrl({ underlying: item.underlying, quoteDate: d.quote_date, root: roots[0]?.root, snapshot: 'eod' }),
      });
    }
  }
  return out;
}

const matchesLicensed = (r: LicensedTableRow, search: string) => {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return [r.underlying, r.underlyingId, r.quoteDate, LICENSED_TABLE_KIND, LICENSED_TABLE_SOURCE, ...r.roots].some((v) => v.toLowerCase().includes(q));
};

const TH = 'px-3 py-3 text-xs font-semibold text-fg-muted uppercase tracking-wider';

export default function OptionSheetsPage() {
  const [sheets, setSheets] = useState<OptionSheetSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<OptionSheetKind | typeof LICENSED_TABLE_KIND | ''>('');
  const [licensed, setLicensed] = useState<LicensedTableRow[]>([]);
  // The open sheet is in the address (?sheet=<id>): reload and Back work.
  const [searchParams, setSearchParams] = useSearchParams();
  const openId = searchParams.get('sheet');
  const setOpenId = (id: string | null) => {
    const params = new URLSearchParams(searchParams);
    if (id) params.set('sheet', id);
    else params.delete('sheet');
    setSearchParams(params, { replace: id === null && !openId });
  };
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** The sheet just deleted: the notice offers to restore it. */
  const [deleted, setDeleted] = useState<{ id: string; name: string } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const curves = useCurvesById();

  const reload = useCallback(async () => {
    const res = await listAllOptionSheets();
    if (!res.ok) {
      setError(`${res.envelope.code}: ${res.envelope.error}`);
      setSheets([]);
      return;
    }
    setError(null);
    setSheets(res.data);
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    let cancelled = false;
    // No licensed table on this install (available: false) or any error: nothing added.
    void fetchUnderlyings().then((res) => {
      if (!cancelled && res.ok && res.data.available !== false) setLicensed(licensedTableRows(res.data));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const shown = useMemo(
    () => (sheets ?? []).filter((s) => (!kind || s.kind === kind) && matchesSearch(s, search)),
    [sheets, kind, search],
  );
  const shownLicensed = useMemo(
    () => (sheets === null || (kind && kind !== LICENSED_TABLE_KIND) ? [] : licensed.filter((r) => matchesLicensed(r, search))),
    [sheets, licensed, kind, search],
  );
  const shownCount = (kind === LICENSED_TABLE_KIND ? 0 : shown.length) + shownLicensed.length;
  const restore = async () => {
    if (!deleted) return;
    setRestoring(true);
    const res = await restoreOptionSheet(deleted.id);
    setRestoring(false);
    if (!res.ok) {
      setError(`${res.envelope.code}: ${res.envelope.error}`);
      return;
    }
    setDeleted(null);
    setNotice(`Restored “${res.data.name}”.`);
    void reload();
  };
  const kinds = useMemo(() => OPTION_SHEET_KINDS.filter((k) => k !== 'licensed_copy' || (sheets ?? []).some((s) => s.kind === k)), [sheets]);
  const savedShown = kind === LICENSED_TABLE_KIND ? [] : shown;
  const total = (sheets ?? []).length + licensed.length;

  return (
    <PageShell title="Option sheets">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-semibold text-fg">Option sheets</h1>
            <p className="text-fg-muted mt-1">Saved option-quote sheets: what the Vol Workbench fits forwards and surfaces on.</p>
          </div>
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="px-3 py-1.5 text-sm font-medium text-accent-fg bg-accent rounded-lg hover:bg-accent-hover whitespace-nowrap"
            data-testid="os-new"
          >
            New sheet
          </button>
        </div>

        {notice && (
          <div className="mb-4 px-4 py-2 rounded-lg bg-ok-tint border border-ok-line text-sm text-ok flex items-center justify-between" data-testid="os-notice">
            <span>
              {notice}
              {deleted && (
                <button type="button" onClick={() => void restore()} disabled={restoring} className="ml-3 underline font-medium hover:text-ok" data-testid="os-restore">
                  {restoring ? 'Restoring…' : 'Restore'}
                </button>
              )}
            </span>
            <button onClick={() => { setNotice(null); setDeleted(null); }} className="text-ok hover:text-ok text-lg leading-none" aria-label="dismiss notice">×</button>
          </div>
        )}
        {error && <div className="mb-4 p-3 rounded-lg bg-error-tint border border-error-line text-sm text-error" data-testid="os-error">{error}</div>}

        <div className="bg-surface-raised border border-line rounded-xl p-4 mb-4">
          <div className="flex gap-3 items-center flex-wrap">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, underlying, source"
              className="px-3 py-1.5 text-sm border border-line-strong rounded-lg min-w-[260px]"
              aria-label="Search option sheets"
              data-testid="os-search"
            />
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as OptionSheetKind | typeof LICENSED_TABLE_KIND | '')}
              className="px-3 py-1.5 text-sm border border-line-strong rounded-lg"
              aria-label="Kind"
              data-testid="os-kind-filter"
            >
              <option value="">All kinds</option>
              {kinds.map((k) => <option key={k} value={k}>{OPTION_SHEET_KIND_LABEL[k]}</option>)}
              {licensed.length > 0 && <option value={LICENSED_TABLE_KIND}>Licensed (option-quote table)</option>}
            </select>
            <span className="text-xs text-fg-disabled ml-auto" data-testid="os-count">{shownCount} sheet{shownCount === 1 ? '' : 's'}</span>
          </div>
        </div>

        <div className="bg-surface-raised border border-line rounded-xl overflow-hidden">
          {sheets === null ? (
            <div className="p-6 text-sm text-fg-muted">Loading option sheets…</div>
          ) : shownCount === 0 ? (
            <div className="p-6">
              <PanelPlaceholder
                icon="timeSeries"
                title={total === 0 ? 'No option sheets' : 'No sheet matches the filters'}
                description={total === 0 ? 'Use “New sheet” to upload, paste or generate one.' : 'Clear the search or the kind filter.'}
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[960px]" data-testid="os-table">
                <thead>
                  <tr className="bg-surface border-b border-line">
                    <th className={`text-left ${TH}`}>Name</th>
                    <th className={`text-left ${TH}`}>Kind</th>
                    <th className={`text-left ${TH}`}>Underlying</th>
                    <th className={`text-left ${TH}`}>As of</th>
                    <th className={`text-right ${TH}`}>Spot</th>
                    <th className={`text-right ${TH}`}>Lines</th>
                    <th className={`text-right ${TH}`}>Expiries</th>
                    <th className={`text-left ${TH}`}>Curve</th>
                    <th className={`text-left ${TH}`}>Source</th>
                    <th className={`text-left ${TH}`}>Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {savedShown.map((s) => (
                    <tr
                      key={s.id}
                      className={`border-b border-line-subtle cursor-pointer hover:bg-surface ${openId === s.id ? 'bg-surface' : ''}`}
                      onClick={() => setOpenId(s.id)}
                      data-testid={`os-row-${s.id}`}
                    >
                      <td className="px-3 py-3 text-sm font-medium text-fg">{s.name}</td>
                      <td className="px-3 py-3"><OptionSheetKindBadge kind={s.kind} /></td>
                      <td className="px-3 py-3 text-sm text-fg-secondary font-mono">{s.underlying_id}</td>
                      <td className="px-3 py-3 text-sm text-fg-secondary tabular-nums">{s.as_of_date}</td>
                      <td className="px-3 py-3 text-sm text-fg-secondary text-right tabular-nums">{fmtNum(s.spot, 2)}</td>
                      <td className="px-3 py-3 text-sm text-fg-secondary text-right tabular-nums">{s.lines.toLocaleString('en-US')}</td>
                      <td className="px-3 py-3 text-sm text-fg-secondary text-right tabular-nums">{s.expiries}</td>
                      <td className="px-3 py-3 text-xs max-w-[200px] truncate"><CurveRefLink id={s.discount_curve_id} curves={curves} testId={`os-curve-${s.id}`} /></td>
                      <td className="px-3 py-3 text-xs text-fg-muted max-w-[220px] truncate" title={s.provenance?.source ?? ''}>{s.provenance?.source ?? '—'}</td>
                      <td className="px-3 py-3 text-xs text-fg-muted whitespace-nowrap">{fmtDateTime(s.updated_at ?? s.created_at)}</td>
                    </tr>
                  ))}
                  {shownLicensed.map((r) => (
                    <tr key={`lic-${r.key}`} className="border-b border-line-subtle bg-warn-tint/40" data-testid={`os-licensed-row-${r.underlying}-${r.quoteDate}`}>
                      <td className="px-3 py-3 text-sm font-medium text-fg">
                        {r.underlying} {r.quoteDate}
                        {r.roots.length > 0 && <span className="ml-1 text-xs font-normal text-fg-muted">({r.roots.join(', ')})</span>}
                      </td>
                      <td className="px-3 py-3"><OptionSheetKindBadge kind={LICENSED_TABLE_KIND} /></td>
                      <td className="px-3 py-3 text-sm text-fg-secondary font-mono">{r.underlyingId}</td>
                      <td className="px-3 py-3 text-sm text-fg-secondary tabular-nums">{r.quoteDate}</td>
                      <td className="px-3 py-3 text-sm text-fg-disabled text-right">—</td>
                      <td className="px-3 py-3 text-sm text-fg-secondary text-right tabular-nums">{r.lines === null ? '—' : r.lines.toLocaleString('en-US')}</td>
                      <td className="px-3 py-3 text-sm text-fg-secondary text-right tabular-nums" title={r.roots.length > 1 ? 'summed over the roots' : undefined}>{r.expiries ?? '—'}</td>
                      <td className="px-3 py-3 text-xs text-fg-disabled">—</td>
                      <td className="px-3 py-3 text-xs text-fg-muted max-w-[220px] truncate" title={LICENSED_TABLE_SOURCE}>{LICENSED_TABLE_SOURCE}</td>
                      <td className="px-3 py-3 text-xs whitespace-nowrap">
                        <Link to={r.href} className="text-accent underline hover:text-accent-hover" data-testid={`os-licensed-open-${r.underlying}-${r.quoteDate}`}>
                          Open in Vol Workbench
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

      {openId && (
        <OptionSheetDrawer
          id={openId}
          summary={(sheets ?? []).find((s) => s.id === openId)}
          onClose={() => setOpenId(null)}
          onChanged={() => void reload()}
          onDeleted={(name) => {
            setDeleted({ id: openId, name });
            setOpenId(null);
            setNotice(`Deleted “${name}”.`);
            void reload();
          }}
        />
      )}
      {creating && (
        <NewSheetModal
          onClose={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            setDeleted(null);
            setNotice(`Saved “${s.name}”.`);
            setSheets((list) => [s, ...(list ?? []).filter((x) => x.id !== s.id)]);
            void reload();
          }}
        />
      )}
    </PageShell>
  );
}
