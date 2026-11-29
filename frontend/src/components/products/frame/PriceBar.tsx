// The price bar of every trade page: one Price button (disabled, with the
// reason, while an input is missing or the pre-flight date check holds), the
// note about unsaved edits, and the last run: its timing, request id, Copy and
// View trace.
import { Link } from 'react-router-dom';

export interface PriceBarProps {
  onPrice: () => void;
  loading: boolean;
  /** Inputs that must be fixed before pricing (the button is disabled). */
  blockers?: string[];
  /** Why the pre-flight holds the price (inputs dated after the As-Of); the button is disabled. */
  heldReason?: string | null;
  /** A saved trade edited on screen: Price values the form. */
  unsavedEdits?: boolean;
  durationMs?: number;
  requestId?: string;
  /** Time of the last price (shown with its timing). */
  pricedAt?: Date | null;
  /** The request body of the last price call ("Request JSON" downloads it). */
  lastRequest?: unknown;
  /** File name of the downloaded request (without extension). */
  requestFileName?: string;
}

function downloadRequest(body: unknown, name: string) {
  const blob = new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name}.json`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export default function PriceBar({ onPrice, loading, blockers = [], heldReason, unsavedEdits, durationMs, requestId, pricedAt, lastRequest, requestFileName = 'price-request' }: PriceBarProps) {
  const disabled = loading || blockers.length > 0 || Boolean(heldReason);
  const reason = blockers.length > 0 ? 'Fix the inputs listed below to price.' : heldReason || undefined;
  const showTrace = Boolean(requestId);
  return (
    <section className="rounded-xl border border-line bg-surface-raised p-5" aria-label="Price" data-testid="price-bar">
      {unsavedEdits ? (
        <p className="mb-3 text-xs text-warn" data-testid="unsaved-edits-note">
          Unsaved edits: Price values the form on screen, not the saved version. Save to update the stored trade.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={onPrice}
          disabled={disabled}
          title={reason}
          aria-describedby={reason ? 'price-bar-reason' : undefined}
          className="min-w-[160px] rounded-lg bg-accent px-6 py-2.5 text-sm font-medium text-accent-fg transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          data-testid="price-button"
        >
          {loading ? 'Pricing…' : 'Price'}
        </button>
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs text-fg-muted" data-testid="price-bar-last-run">
          {durationMs !== undefined ? (
            <span data-testid="price-bar-timing">
              Last run {pricedAt ? `${pricedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ` : ''}
              {durationMs.toFixed(0)} ms
            </span>
          ) : (
            <span>Not priced yet</span>
          )}
          {showTrace && requestId ? (
            <>
              <span className="break-all font-mono text-[11px] text-fg-disabled select-all" title="Request id of the last price call" data-testid="pricing-request-id">
                {requestId}
              </span>
              <button
                type="button"
                onClick={() => void navigator.clipboard?.writeText(requestId)}
                className="rounded border border-line bg-surface-raised px-2 py-0.5 text-[11px] font-medium text-fg-secondary hover:bg-surface-sunken"
              >
                Copy
              </button>
              <Link
                to={`/investigate?request_id=${encodeURIComponent(requestId)}`}
                className="rounded border border-line bg-surface-raised px-2 py-0.5 text-[11px] font-medium text-fg-secondary hover:bg-surface-sunken"
              >
                View trace
              </Link>
            </>
          ) : null}
          {lastRequest ? (
            <button
              type="button"
              onClick={() => downloadRequest(lastRequest, requestFileName)}
              title="Download the request of the last price call (JSON)"
              className="rounded border border-line bg-surface-raised px-2 py-0.5 text-[11px] font-medium text-fg-secondary hover:bg-surface-sunken"
              data-testid="price-bar-request-json"
            >
              Request JSON
            </button>
          ) : null}
        </div>
      </div>
      {reason && !loading ? (
        <p id="price-bar-reason" className="mt-3 text-xs text-fg-muted" data-testid="price-bar-reason">
          {reason}
        </p>
      ) : null}
      {blockers.length > 0 ? (
        <ul className="mt-2 list-disc pl-5 text-xs text-fg-muted" data-testid="price-blockers">
          {blockers.map(p => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
