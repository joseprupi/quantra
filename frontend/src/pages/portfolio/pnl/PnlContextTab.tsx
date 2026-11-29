// Where a report's numbers come from: the runs and passes it read (A, B, the
// roll, the cash pass, one pass per factor; each opens its run page; the live
// status of A and B from the report's progress, of the passes from their
// runs), the two snapshots and what changed between them, the FX rates used,
// versions, who and when.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { RunStatusChip } from '../../../components/portfolio/RunStatus';
import { SnapshotLinkChip } from '../../../components/portfolio/SnapshotChips';
import { Card } from '../../../components/ui/Field';
import { formatDuration, type RunResponse } from '../../../lib/api/runs';
import { factorName, isReportActive, listReportPasses, type MarketChange, type PnlReport, type SnapshotContext } from '../../../lib/api/pnl';
import { formatTimestamp } from '../../../lib/time';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

const TH = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-fg-muted';
const CHANGE_LABEL: Record<string, string> = { changed: 'new version', added: 'only in B', removed: 'only in A', quotes_moved: 'quotes moved' };

interface PassRow {
  role: string;
  id: string | null | undefined;
  as_of?: string | null;
  snapshot?: string | null;
  status?: string | null;
  done?: number;
  total?: number;
  wall_ms?: number | null;
}

/** A, B, the roll and the factor passes, with the live status of each (the passes from `/v1/runs?pnl_report_id=`). */
export function passRows(report: PnlReport, passes: RunResponse[]): PassRow[] {
  const byId = new Map(passes.map(p => [p.id, p]));
  const fromRun = (role: string, id: string | null | undefined, fallback?: { status?: string | null; as_of?: string | null; wall_ms?: number | null; progress?: { done?: number; total?: number } | null }): PassRow => {
    const r = id ? byId.get(id) : undefined;
    return {
      role,
      id,
      as_of: r?.as_of ?? fallback?.as_of,
      snapshot: r?.market_snapshot_name ?? null,
      status: r?.status ?? fallback?.status,
      done: r?.progress.done ?? fallback?.progress?.done,
      total: r?.progress.total ?? fallback?.progress?.total,
      wall_ms: r?.timing?.wall_ms ?? fallback?.wall_ms,
    };
  };
  const runs = report.progress?.runs ?? {};
  const rows: PassRow[] = [
    { ...fromRun('Valuation A', report.run_a_id, runs.a ?? undefined), snapshot: report.context?.snapshot_a?.name ?? null },
    { ...fromRun('Valuation B', report.run_b_id, runs.b ?? undefined), snapshot: report.context?.snapshot_b?.name ?? null },
  ];
  // The roll and cash passes: live from the passes list; the context's copy only for the date and size (its status is the one at writing time).
  const stale = (r?: { as_of?: string | null; wall_ms?: number | null; progress?: { done?: number; total?: number } | null }) => (r ? { as_of: r.as_of, wall_ms: r.wall_ms, progress: r.progress } : undefined);
  if (report.roll_run_id) rows.push({ ...fromRun('Carry: A’s market at B’s date', report.roll_run_id, stale(report.context?.runs?.roll)), snapshot: report.context?.snapshot_a?.name ?? null });
  if (report.cash_run_id) rows.push({ ...fromRun('Cash: flows paid between A and B', report.cash_run_id, stale(report.context?.runs?.cash)), snapshot: report.context?.snapshot_a?.name ?? null });
  for (const f of report.factor_runs ?? []) rows.push({ ...fromRun(`Market change: ${factorName(f)}`, f.run_id), snapshot: report.context?.snapshot_a?.name ?? null });
  return rows;
}

function PassesTable({ report }: { report: PnlReport }) {
  const [technical] = useShowTechnicalDetails();
  const [passes, setPasses] = useState<RunResponse[]>([]);
  const active = isReportActive(report.status);
  const stamp = `${report.status}|${report.progress?.stage}|${report.progress?.roll?.done ?? ''}`;
  useEffect(() => {
    let live = true;
    listReportPasses(report.id).then(res => live && res.ok && setPasses(res.data.items ?? []));
    return () => {
      live = false;
    };
  }, [report.id, stamp]);
  const rows = passRows(report, passes);
  return (
    <div className="overflow-x-auto rounded-lg border border-line">
      <table className="w-full text-sm" data-testid="pnl-passes">
        <thead>
          <tr className="border-b border-line bg-surface-sunken">
            <th scope="col" className={`${TH} text-left`}>Valuation</th>
            <th scope="col" className={`${TH} text-left`}>Snapshot</th>
            <th scope="col" className={`${TH} text-left`}>As of</th>
            <th scope="col" className={`${TH} text-left`}>Status</th>
            <th scope="col" className={`${TH} text-right`}>Trades</th>
            {technical ? <th scope="col" className={`${TH} text-right`}>Wall time</th> : null}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={`${r.role}:${r.id ?? ''}`} className="border-b border-line-subtle last:border-0" data-testid="pnl-pass-row">
              <td className="px-3 py-2">
                {r.id ? (
                  <Link to={`/portfolio/runs/${encodeURIComponent(r.id)}`} className="text-fg hover:text-accent hover:underline" data-testid="pnl-pass-link">
                    {r.role}
                  </Link>
                ) : (
                  <span className="text-fg-muted">{r.role} (not queued yet)</span>
                )}
                {r.id && technical ? <span className="ml-2 font-mono text-[11px] text-fg-muted">{r.id.slice(0, 8)}</span> : null}
              </td>
              <td className="px-3 py-2 text-xs text-fg-secondary">{r.snapshot ?? '—'}</td>
              <td className="px-3 py-2 text-xs text-fg-secondary">{r.as_of ?? '—'}</td>
              <td className="px-3 py-2">{r.status ? <RunStatusChip status={r.status} /> : '—'}</td>
              <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">
                {r.total != null ? `${(r.done ?? 0).toLocaleString('en-US')} / ${r.total.toLocaleString('en-US')}` : '—'}
              </td>
              {technical ? <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">{formatDuration(r.wall_ms ?? null)}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
      {active ? <p className="px-3 py-2 text-[11px] text-fg-muted">The valuations refresh with the report.</p> : null}
    </div>
  );
}

function SnapshotCard({ label, s }: { label: string; s?: SnapshotContext }) {
  if (!s) return null;
  return (
    <div className="rounded-lg bg-surface-sunken p-3 text-xs" data-testid={`pnl-context-${label === 'A' ? 'a' : 'b'}`}>
      <p className="mb-1 text-fg-muted">Snapshot {label}</p>
      <SnapshotLinkChip id={s.id} name={s.name} asOf={s.as_of} />
      <p className="mt-1 text-fg-secondary">
        as of {s.as_of ?? '—'} · {(s.item_count ?? 0).toLocaleString('en-US')} objects · {(s.quote_count ?? 0).toLocaleString('en-US')} quotes
      </p>
      {s.content_hash ? <p className="font-mono text-[11px] text-fg-muted">{s.content_hash}</p> : null}
    </div>
  );
}

function ChangesTable({ changes }: { changes: MarketChange[] }) {
  const [all, setAll] = useState(false);
  const sorted = [...changes].sort((a, b) => Number(!!b.in_roll) - Number(!!a.in_roll) || (b.quotes_moved ?? 0) - (a.quotes_moved ?? 0));
  const shown = all ? sorted : sorted.slice(0, 25);
  return (
    <div className="overflow-x-auto rounded-lg border border-line">
      <table className="w-full text-sm" data-testid="pnl-market-changes">
        <thead>
          <tr className="border-b border-line bg-surface-sunken">
            <th scope="col" className={`${TH} text-left`}>Market object</th>
            <th scope="col" className={`${TH} text-left`}>Kind</th>
            <th scope="col" className={`${TH} text-left`}>Change</th>
            <th scope="col" className={`${TH} text-right`}>Version A → B</th>
            <th scope="col" className={`${TH} text-right`}>Quotes moved</th>
            <th scope="col" className={`${TH} text-left`}>Roll</th>
          </tr>
        </thead>
        <tbody>
          {shown.map(c => (
            <tr key={`${c.kind}:${c.id}`} className="border-b border-line-subtle last:border-0" data-testid="pnl-change-row">
              <td className="px-3 py-2 text-fg" title={c.moved_quote_ids?.length ? `Moved: ${c.moved_quote_ids.join(', ')}` : undefined}>
                {c.name || c.id.slice(0, 8)}
              </td>
              <td className="px-3 py-2 text-xs text-fg-secondary">{c.kind.replace(/_/g, ' ')}</td>
              <td className="px-3 py-2 text-xs text-fg-secondary">{CHANGE_LABEL[c.change] ?? c.change}</td>
              <td className="px-3 py-2 text-right font-mono text-xs text-fg-secondary">
                {c.version_a ?? '—'} → {c.version_b ?? '—'}
              </td>
              <td className="px-3 py-2 text-right tabular-nums text-fg-secondary">{(c.quotes_moved ?? 0).toLocaleString('en-US')}</td>
              <td className="px-3 py-2 text-xs text-fg-muted">{c.in_roll ? 'read at B (fixings)' : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {sorted.length > shown.length ? (
        <button type="button" className="w-full border-t border-line px-3 py-2 text-xs text-accent hover:underline" onClick={() => setAll(true)}>
          Show all {sorted.length.toLocaleString('en-US')}
        </button>
      ) : null}
    </div>
  );
}

export default function PnlContextTab({ report }: { report: PnlReport }) {
  const c = report.context ?? {};
  const t = report.timing ?? {};
  const changes = c.market_changes ?? [];
  const [technical] = useShowTechnicalDetails();
  return (
    <div className="space-y-5" data-testid="pnl-context">
      <Card title="Valuations used" description="The two valuations the report compares and the revaluations it made for the carry and for each market change; each opens its page with its results.">
        <PassesTable report={report} />
        {technical && t.wall_ms != null ? (
          <p className="mt-2 text-xs text-fg-muted" data-testid="pnl-timing">
            Report {formatDuration(t.wall_ms)} from queued to done
            {t.roll_wall_ms != null ? ` · roll ${formatDuration(t.roll_wall_ms)}` : ''}
            {t.cash_wall_ms != null ? ` · cash pass ${formatDuration(t.cash_wall_ms)}` : ''}
            {t.factor_wall_ms != null ? ` · factor passes ${formatDuration(t.factor_wall_ms)}` : ''}
            {t.compute_ms != null ? ` · lines and summary ${formatDuration(t.compute_ms)}` : ''}.
          </p>
        ) : null}
      </Card>
      <Card title="Market" description="The two frozen snapshots and the market objects that differ between them (index fixings are read at B for the carry: a fixing between the dates is history, not a market move).">
        <div className="mb-3 grid grid-cols-1 gap-3 md:grid-cols-2">
          <SnapshotCard label="A" s={c.snapshot_a} />
          <SnapshotCard label="B" s={c.snapshot_b} />
        </div>
        <p className="mb-2 text-xs text-fg-secondary" data-testid="pnl-quotes-moved">
          {(c.quotes_moved ?? 0).toLocaleString('en-US')} of {(c.quotes_compared ?? 0).toLocaleString('en-US')} frozen quotes moved · {changes.length.toLocaleString('en-US')} market{' '}
          {changes.length === 1 ? 'object' : 'objects'} changed
        </p>
        {changes.length ? <ChangesTable changes={changes} /> : null}
      </Card>
      <Card title="FX rates" description={`Every amount converts to ${report.reporting_currency ?? 'the book currency'} with snapshot B’s FX spots (the same rate for A, B, the carry and every component).`}>
        <table className="text-sm" data-testid="pnl-fx-rates">
          <tbody>
            {(c.fx_rates ?? []).map(f => (
              <tr key={f.currency}>
                <td className="py-1 pr-4 font-mono text-xs text-fg">
                  {f.currency}/{f.reporting_currency}
                </td>
                <td className="py-1 pr-4 text-right font-mono text-xs">{f.rate == null ? <span className="text-warn">no rate</span> : f.rate.toLocaleString('en-US', { maximumFractionDigits: 8 })}</td>
                <td className="py-1 text-xs text-fg-muted">{f.source ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <p className="text-xs text-fg-muted">
        Queued {formatTimestamp(report.created_at)}
        {report.created_by ? ` by ${report.created_by}` : ''}
        {c.engine_version ? ` · engine ${c.engine_version}` : ''}
        {c.platform_version ? ` · platform ${c.platform_version}` : ''}
        {c.include_sub_books === false ? ' · without the books below' : ''} · report <span className="font-mono">{report.id}</span>
      </p>
    </div>
  );
}
