// A valuation run's status chip and progress bar (list rows and the run
// detail header use the same ones).
import { progressFraction, type RunProgress, type RunStatus } from '../../lib/api/runs';

const STATUS_CLASS: Record<RunStatus, string> = {
  queued: 'border-line-strong bg-surface-sunken text-fg-secondary',
  running: 'border-info-line bg-info-tint text-info',
  done: 'border-ok-line bg-ok-tint text-ok',
  failed: 'border-error-line bg-error-tint text-error',
  cancelled: 'border-warn-line bg-warn-tint text-warn',
};

const STATUS_LABEL: Record<RunStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export function runStatusLabel(status: RunStatus | string): string {
  return STATUS_LABEL[status as RunStatus] ?? status;
}

export function RunStatusChip({ status, cancelRequested }: { status: RunStatus | string; cancelRequested?: boolean }) {
  const cls = STATUS_CLASS[status as RunStatus] ?? 'border-line bg-surface-sunken text-fg-secondary';
  return (
    <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium ${cls}`} data-testid="run-status" data-status={status}>
      {status === 'running' ? <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" aria-hidden="true" /> : null}
      {runStatusLabel(status)}
      {cancelRequested && (status === 'running' || status === 'queued') ? <span className="font-normal">(cancelling)</span> : null}
    </span>
  );
}

/** done / total with the priced / refused / failed / timed-out split as stacked segments. */
export function RunProgressBar({
  progress,
  status,
  compact = false,
  unit = 'trades',
}: {
  progress: RunProgress;
  status: RunStatus | string;
  compact?: boolean;
  /** What the progress counts (plural): trades, scenarios, blocks. */
  unit?: string;
}) {
  const total = progress.total || 0;
  const pct = (n: number) => (total ? `${(Math.max(0, n) / total) * 100}%` : '0%');
  const frac = progressFraction(progress);
  const label = total ? `${progress.done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} ${unit}` : status === 'queued' ? 'Waiting to start' : 'Starting';
  return (
    <div className={compact ? 'min-w-[9rem]' : 'w-full'} data-testid="run-progress" data-done={progress.done} data-total={total}>
      <div
        className={`flex overflow-hidden rounded-full bg-surface-sunken ${compact ? 'h-1.5' : 'h-2.5'}`}
        role="progressbar"
        aria-label="Run progress"
        aria-valuemin={0}
        aria-valuemax={total || 1}
        aria-valuenow={progress.done}
        aria-valuetext={label}
      >
        <span className="h-full bg-ok" style={{ width: pct(progress.priced) }} />
        <span className="h-full bg-warn" style={{ width: pct(progress.refused) }} />
        <span className="h-full bg-error" style={{ width: pct(progress.failed) }} />
        <span className="h-full bg-warn/60" style={{ width: pct(progress.timed_out ?? 0) }} data-testid="run-progress-timed-out" />
      </div>
      <p className={`mt-1 tabular-nums text-fg-muted ${compact ? 'text-[11px]' : 'text-xs'}`}>
        {label}
        {total ? ` · ${Math.floor(frac * 100)}%` : ''}
      </p>
    </div>
  );
}
