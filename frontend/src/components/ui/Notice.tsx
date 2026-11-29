import type { ReactNode } from 'react';

interface NoticeProps {
  tone?: 'ok' | 'info' | 'warn';
  children: ReactNode;
  /** An inline action after the text (e.g. Restore). */
  action?: { label: string; onClick: () => void; busy?: boolean; busyLabel?: string };
  onDismiss?: () => void;
  className?: string;
  testId?: string;
}

const TONE = {
  ok: 'border-ok-line bg-ok-tint text-ok',
  info: 'border-info-line bg-info-tint text-info',
  warn: 'border-warn-line bg-warn-tint text-warn',
} as const;

/** A one-line status message, optionally with an action (the Restore notice after a delete). */
export default function Notice({ tone = 'ok', children, action, onDismiss, className = '', testId }: NoticeProps) {
  return (
    <div role="status" className={`mb-4 flex items-center justify-between gap-3 rounded-lg border px-4 py-2 text-sm ${TONE[tone]} ${className}`.trim()} data-testid={testId}>
      <span>
        {children}
        {action ? (
          <button type="button" onClick={action.onClick} disabled={action.busy} className="ml-3 font-medium underline hover:text-fg disabled:opacity-60">
            {action.busy ? action.busyLabel ?? `${action.label}…` : action.label}
          </button>
        ) : null}
      </span>
      {onDismiss ? (
        <button type="button" onClick={onDismiss} aria-label="Dismiss" className="text-lg leading-none opacity-70 hover:opacity-100">
          ×
        </button>
      ) : null}
    </div>
  );
}
