import { useState } from 'react';
import { describeApiError, type DescribedError } from '../../lib/api/apiError';

interface ErrorBannerProps {
  /** An error of any kind (ApiError, Error, envelope result) or an already-described one. */
  error: unknown;
  /** Lower-case entity name for name-conflict and not-found wording ("curve set"). */
  thing?: string;
  /** Short context shown before the message ("Could not save"). */
  title?: string;
  onDismiss?: () => void;
  /** A button next to the message (e.g. "Reload" after a version conflict). */
  action?: { label: string; onClick: () => void };
  className?: string;
}

function isDescribed(value: unknown): value is DescribedError {
  return !!value && typeof value === 'object' && !(value instanceof Error) && 'message' in value && 'details' in value && 'code' in value;
}

/**
 * The one error box: message, the API's field-level details, and the request
 * id (copyable) to quote when reporting a problem.
 */
export default function ErrorBanner({ error, thing, title, onDismiss, action, className = '' }: ErrorBannerProps) {
  const [copied, setCopied] = useState(false);
  if (!error) return null;
  const d = isDescribed(error) ? error : typeof error === 'string' ? { message: error, details: [], code: '' } : describeApiError(error, thing);
  const copy = () => {
    if (!d.requestId) return;
    void navigator.clipboard?.writeText(d.requestId).then(() => setCopied(true));
  };
  return (
    <div role="alert" className={`mb-4 rounded-lg border border-error-line bg-error-tint px-4 py-3 text-sm text-error ${className}`.trim()} data-testid="error-banner">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p>
            {title ? <span className="font-semibold">{title}: </span> : null}
            {d.message}
          </p>
          {d.details.length > 0 ? (
            <ul className="mt-1 list-disc pl-5 space-y-0.5">
              {d.details.map((line, i) => (
                <li key={i} className="break-words">{line}</li>
              ))}
            </ul>
          ) : null}
          {action ? (
            <button
              type="button"
              onClick={action.onClick}
              className="mt-2 rounded-md border border-error-line px-2.5 py-1 text-xs font-medium hover:bg-surface-hover"
              data-testid="error-banner-action"
            >
              {action.label}
            </button>
          ) : null}
          {d.requestId ? (
            <p className="mt-1 text-xs text-fg-muted">
              Request id <code className="font-mono">{d.requestId}</code>{' '}
              <button type="button" onClick={copy} className="underline hover:text-fg">
                {copied ? 'copied' : 'copy'}
              </button>
            </p>
          ) : null}
        </div>
        {onDismiss ? (
          <button type="button" onClick={onDismiss} aria-label="Dismiss" className="text-lg leading-none opacity-70 hover:opacity-100">
            ×
          </button>
        ) : null}
      </div>
    </div>
  );
}
