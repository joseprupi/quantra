// One result of a run in a drawer: the figures, why the trade was not valued
// (one plain sentence; the code, message and details under "Error details"),
// the measures the price returned, the cash flows (runs with "store cash
// flows"), and, with "Show technical details", the pricing-history row the
// run wrote for the trade (read on demand) and the ids.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../../components/ui/Button';
import ErrorBanner from '../../../components/ui/ErrorBanner';
import Modal from '../../../components/ui/Modal';
import { unwrapResult } from '../../../lib/api/apiError';
import { formatAmount, getPricingHistoryRow, type RunResult } from '../../../lib/api/runs';
import { productLabel } from '../../../lib/portfolio/products';
import { resultTradeHref, ResultStatusChip } from './resultUi';
import { plainReason } from '../../../lib/portfolio/plainReasons';
import { useShowTechnicalDetails } from '../../../lib/portfolio/technicalDetails';

function Json({ value, testId }: { value: unknown; testId?: string }) {
  return (
    <pre className="max-h-80 overflow-auto rounded-lg bg-surface-sunken p-3 font-mono text-[11px] leading-relaxed text-fg-secondary" data-testid={testId}>
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function measureText(v: unknown): string {
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('en-US') : String(Number(v.toPrecision(12)));
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export default function ResultDrawer({ result, onClose }: { result: RunResult; onClose: () => void }) {
  const [history, setHistory] = useState<Record<string, unknown> | null>(null);
  const [historyError, setHistoryError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [technical] = useShowTechnicalDetails();
  const href = resultTradeHref(result);
  const scalars = Object.entries(result.measures ?? {}).filter(([, v]) => v === null || typeof v !== 'object');
  const nested = Object.entries(result.measures ?? {}).filter(([, v]) => v !== null && typeof v === 'object');

  const loadHistory = async () => {
    if (!result.pricing_history_id) return;
    setLoading(true);
    setHistoryError(null);
    try {
      setHistory(unwrapResult(await getPricingHistoryRow(result.pricing_history_id)));
    } catch (err) {
      setHistoryError(err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal title={result.trade_name ?? `Trade ${result.trade_id.slice(0, 8)}`} onClose={onClose} variant="drawer" width="sm:max-w-2xl" testId="result-drawer">
      <div className="space-y-5">
        <div className="flex flex-wrap items-center gap-2">
          <ResultStatusChip status={result.status} />
          <span className="text-xs text-fg-muted">
            {productLabel(result.product_kind)}
            {result.book_name ? ` · ${result.book_name}` : ''} · quantity {result.quantity.toLocaleString('en-US')}
          </span>
          {href ? (
            <Link to={href} className="ml-auto text-xs text-accent hover:underline" data-testid="result-open-trade">
              Open trade
            </Link>
          ) : null}
        </div>

        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-lg bg-surface-sunken p-3">
            <dt className="text-xs text-fg-muted">NPV</dt>
            <dd className="mt-0.5 break-all font-mono text-sm font-semibold text-fg" data-testid="result-drawer-npv">
              {result.npv == null ? '—' : `${formatAmount(result.npv)} ${result.currency ?? ''}`}
            </dd>
          </div>
          <div className="rounded-lg bg-surface-sunken p-3">
            <dt className="text-xs text-fg-muted">Position NPV (× quantity)</dt>
            <dd className="mt-0.5 break-all font-mono text-sm font-semibold text-fg">
              {result.position_npv == null ? '—' : `${formatAmount(result.position_npv)} ${result.currency ?? ''}`}
            </dd>
          </div>
          <div className="rounded-lg bg-surface-sunken p-3">
            <dt className="text-xs text-fg-muted">In {result.reporting_currency ?? 'book currency'}</dt>
            <dd className="mt-0.5 break-all font-mono text-sm font-semibold text-fg">
              {result.fx_missing ? <span className="text-warn">no FX rate in the snapshot</span> : result.npv_reporting == null ? '—' : formatAmount(result.npv_reporting)}
              {result.fx_rate != null && !result.fx_missing ? <span className="block text-[11px] font-normal text-fg-muted">FX {result.fx_rate}</span> : null}
            </dd>
          </div>
        </dl>

        {result.error ? (
          <section aria-label="Why it was not valued" className="rounded-lg border border-error-line bg-error-tint p-3" data-testid="result-drawer-error">
            <p className="text-sm text-fg" data-testid="result-drawer-reason">
              {(result.status === 'timed_out' ? plainReason('timed_out') : plainReason(result.error.code, result.error.details, result.error.field, result.error.cause)).text}
            </p>
            {technical ? <details className="mt-2">
              <summary className="cursor-pointer text-xs text-fg-muted">Error details</summary>
              <p className="mt-1 font-mono text-xs font-semibold text-error" data-testid="result-drawer-code">
                {result.error.code}
              </p>
              <p className="mt-1 text-xs text-fg">{result.error.message}</p>
              {result.error.field ? <p className="mt-1 text-xs text-fg-muted">Field: {result.error.field}</p> : null}
              {result.error.details?.length ? <Json value={result.error.details} /> : null}
            </details> : null}
          </section>
        ) : null}

        {scalars.length ? (
          <section aria-label="Measures">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-fg-muted">Measures</h3>
            <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2" data-testid="result-drawer-measures">
              {scalars.map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3 border-b border-line-subtle py-1 text-xs">
                  <dt className="text-fg-muted">{k}</dt>
                  <dd className="font-mono text-fg">{measureText(v)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}
        {nested.length ? (
          <details>
            <summary className="cursor-pointer text-xs font-medium text-fg-muted">Other returned fields ({nested.map(([k]) => k).join(', ')})</summary>
            <Json value={Object.fromEntries(nested)} />
          </details>
        ) : null}
        {result.flows ? (
          <details>
            <summary className="cursor-pointer text-xs font-medium text-fg-muted">Cash flows</summary>
            <Json value={result.flows} testId="result-drawer-flows" />
          </details>
        ) : null}

        {technical ? (
        <section aria-label="Pricing history row">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-fg-muted">Pricing-history row</h3>
          {result.pricing_history_id ? (
            <>
              <p className="mb-2 font-mono text-[11px] text-fg-muted">{result.pricing_history_id}</p>
              {history ? (
                <Json value={history} testId="result-drawer-history" />
              ) : (
                <Button size="sm" onClick={() => void loadHistory()} disabled={loading} data-testid="result-drawer-history-load">
                  {loading ? 'Loading…' : 'View history row'}
                </Button>
              )}
              {historyError ? <ErrorBanner error={historyError} title="Could not read the history row" /> : null}
            </>
          ) : (
            <p className="text-xs text-fg-muted">No history row recorded for this result.</p>
          )}
        </section>

        ) : null}

        {technical ? (
          <p className="font-mono text-[11px] text-fg-disabled">
            position {result.position_id} · trade {result.trade_id}
            {result.priced_trade_id && result.priced_trade_id !== result.trade_id ? ` · priced row ${result.priced_trade_id}` : ''}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
