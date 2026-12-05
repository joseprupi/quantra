// Chips and the progress bar the P&L pages share.
import { reportProgressFraction, stageLabel, type LineCategory, type LineStatus, type PnlReport } from '../../../lib/api/pnl';

const LINE_STATUS: Record<LineStatus, { cls: string; label: string; title: string }> = {
  ok: { cls: 'border-ok-line bg-ok-tint text-ok', label: 'Explained', title: 'Valued in both valuations (and in the carry revaluation)' },
  residual: { cls: 'border-warn-line bg-warn-tint text-warn', label: 'Residual', title: 'Trade in both valuations that could not be revalued for the carry: P&L unexplained' },
  excluded: { cls: 'border-error-line bg-error-tint text-error', label: 'Excluded', title: 'No value in valuation A or B: no P&L' },
};

export function LineStatusChip({ status }: { status: LineStatus | string }) {
  const s = LINE_STATUS[status as LineStatus];
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium ${s?.cls ?? 'border-line bg-surface-sunken text-fg-secondary'}`}
      title={s?.title}
      data-testid="pnl-line-status"
      data-status={status}
    >
      {s?.label ?? status}
    </span>
  );
}

const CATEGORY_CLS: Record<LineCategory, string> = {
  common: 'border-line bg-surface-sunken text-fg-secondary',
  new: 'border-ok-line bg-ok-tint text-ok',
  removed: 'border-error-line bg-error-tint text-error',
  amended: 'border-warn-line bg-warn-tint text-warn',
};

export function LineCategoryChip({ category }: { category: LineCategory | string }) {
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium capitalize ${CATEGORY_CLS[category as LineCategory] ?? 'border-line text-fg-secondary'}`}
      data-testid="pnl-line-category"
      data-category={category}
    >
      {category}
    </span>
  );
}

/** Where a report in progress is: runs A and B, then the passes, then the lines. */
export function ReportProgress({ report, compact = false }: { report: Pick<PnlReport, 'status' | 'progress'>; compact?: boolean }) {
  const frac = reportProgressFraction(report);
  const p = report.progress;
  const detail =
    p?.stage === 'runs'
      ? ['a', 'b']
          .map(k => {
            const r = p.runs?.[k as 'a' | 'b'];
            if (!r) return null;
            const pr = r.progress;
            return `${k.toUpperCase()} ${r.status ?? ''}${pr && pr.total && r.status !== 'done' ? ` ${(pr.done ?? 0).toLocaleString('en-US')}/${pr.total.toLocaleString('en-US')}` : ''}`;
          })
          .filter(Boolean)
          .join(' · ')
      : p?.stage === 'roll' && p.roll
        ? `${(p.roll.done ?? 0).toLocaleString('en-US')} of ${(p.roll.total ?? 0).toLocaleString('en-US')} trades${p.roll.passes && p.roll.passes > 1 ? ` in ${p.roll.passes} passes` : ''}`
        : '';
  const overall =
    p && typeof p.overall_total === 'number' && p.overall_total > 0 && report.status !== 'done'
      ? `${(p.overall_done ?? 0).toLocaleString('en-US')} of ${p.overall_estimated ? 'about ' : ''}${p.overall_total.toLocaleString('en-US')} valuations`
      : '';
  return (
    <div
      className={compact ? 'min-w-[10rem]' : 'w-full'}
      data-testid="pnl-progress"
      data-stage={p?.stage}
      data-done={p?.overall_done ?? undefined}
      data-total={p?.overall_total ?? undefined}
    >
      <div
        className={`overflow-hidden rounded-full bg-surface-sunken ${compact ? 'h-1.5' : 'h-2.5'}`}
        role="progressbar"
        aria-label="Report progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(frac * 100)}
        aria-valuetext={stageLabel(p?.stage)}
      >
        <span className="block h-full bg-accent transition-[width]" style={{ width: `${frac * 100}%` }} />
      </div>
      <p className={`mt-1 tabular-nums text-fg-muted ${compact ? 'text-[11px]' : 'text-xs'}`}>
        {report.status === 'queued' ? 'Waiting to start' : stageLabel(p?.stage)}
        {detail ? ` · ${detail}` : ''}
        {overall ? <span data-testid="pnl-progress-overall">{` · ${overall}`}</span> : null}
      </p>
    </div>
  );
}
