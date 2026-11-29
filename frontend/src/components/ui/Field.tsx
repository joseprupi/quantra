import type { ReactNode } from 'react';

/** Class of every text input and select. */
export const inputClass =
  'w-full rounded-lg border border-line-strong bg-surface-sunken px-3 py-2 text-sm text-fg placeholder:text-fg-disabled focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-60';

/** Class of a compact input (tables, dense grids). */
export const compactInputClass =
  'w-full rounded-md border border-line-strong bg-surface-sunken px-2 py-1 text-xs text-fg placeholder:text-fg-disabled focus:border-accent focus:outline-none';

interface FieldProps {
  label: string;
  /** Unit or extra words after the label ("percent"). */
  unit?: string;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string | null;
  required?: boolean;
  className?: string;
  /** A small control on the label line, right-aligned (a checkbox that changes the
   * field). It shares the label's line height, so the control below stays level with
   * the controls of the neighbouring fields. */
  aside?: ReactNode;
  children: ReactNode;
}

/** Label, control, hint and error, laid out the same way everywhere. */
export function Field({ label, unit, htmlFor, hint, error, required, className = '', aside, children }: FieldProps) {
  const labelEl = (
    <label htmlFor={htmlFor} className={`${aside ? 'min-w-0 truncate' : 'mb-1.5 block'} text-xs font-medium text-fg-muted`}>
      {label}
      {unit ? <span className="font-normal text-fg-disabled"> ({unit})</span> : null}
      {required ? <span className="text-error"> *</span> : null}
    </label>
  );
  return (
    <div className={className}>
      {aside ? (
        <div className="mb-1.5 flex h-4 items-center justify-between gap-2 text-xs leading-4">
          {labelEl}
          <div className="flex shrink-0 items-center">{aside}</div>
        </div>
      ) : (
        labelEl
      )}
      {children}
      {error ? (
        <p className="mt-1 text-xs text-error" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1 text-xs text-fg-muted">{hint}</p>
      ) : null}
    </div>
  );
}

/** A titled panel of a form or page. */
export function Card({ title, description, actions, children, className = '' }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-line bg-surface-raised p-5 ${className}`.trim()}>
      {title || actions ? (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            {title ? <h2 className="text-sm font-semibold text-fg">{title}</h2> : null}
            {description ? <p className="mt-1 text-xs text-fg-muted">{description}</p> : null}
          </div>
          {actions}
        </div>
      ) : null}
      {children}
    </section>
  );
}
