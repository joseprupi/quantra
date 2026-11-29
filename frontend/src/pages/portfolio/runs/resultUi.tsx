// Bits the results table and the result drawer share.
import { resultStatusLabel, type ResultStatus, type RunResult } from '../../../lib/api/runs';
import { tradeHref } from '../../../lib/portfolio/products';

const RESULT_STATUS_CLASS: Record<ResultStatus, string> = {
  priced: 'border-ok-line bg-ok-tint text-ok',
  refused: 'border-warn-line bg-warn-tint text-warn',
  failed: 'border-error-line bg-error-tint text-error',
  timed_out: 'border-warn-line bg-warn-tint text-warn',
};

export function ResultStatusChip({ status }: { status: ResultStatus | string }) {
  const cls = RESULT_STATUS_CLASS[status as ResultStatus] ?? 'border-line bg-surface-sunken text-fg-secondary';
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium ${cls}`} data-testid="result-status" data-status={status}>
      {resultStatusLabel(status)}
    </span>
  );
}

/** Where a result's trade opens (the position's trade record). */
export function resultTradeHref(r: Pick<RunResult, 'product_kind' | 'trade_id'>): string | undefined {
  return tradeHref(r.product_kind, r.trade_id);
}
