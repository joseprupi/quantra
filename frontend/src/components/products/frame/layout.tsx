// The grid, cards and field rows every trade page is built from. One rhythm:
// a 12-column grid with 16 px gutters, cards with 20 px padding, fields on a
// 16 px grid with the label above the control.
import type { ReactNode } from 'react';
import { Field, inputClass, compactInputClass } from '../../ui/Field';

export { Field, inputClass, compactInputClass };

/** Field rows: one column on a phone, two on a tablet, `cols` from `lg`. */
export function FieldGrid({ cols = 3, children, testId }: { cols?: 2 | 3 | 4; children: ReactNode; testId?: string }) {
  const lg = { 2: 'lg:grid-cols-2', 3: 'lg:grid-cols-3', 4: 'lg:grid-cols-4' }[cols];
  return (
    <div className={`grid grid-cols-1 items-start gap-4 sm:grid-cols-2 ${lg}`} data-testid={testId}>
      {children}
    </div>
  );
}

/** A field spanning the whole row of its grid. */
export function FullRow({ children }: { children: ReactNode }) {
  return <div className="sm:col-span-2 lg:col-span-full">{children}</div>;
}

/** A sub-heading inside a section (e.g. "Fixed leg" inside "Schedule"). */
export function SubHeading({ children }: { children: ReactNode }) {
  return <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-fg-muted">{children}</h3>;
}

/**
 * A titled card of the trade page (pricing context, each body section,
 * results). `actions` sit right of the title.
 */
export function TradeSection({
  title,
  description,
  actions,
  children,
  testId,
  ariaLabel,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  testId?: string;
  ariaLabel?: string;
}) {
  return (
    <section className="rounded-xl border border-line bg-surface-raised p-5" data-testid={testId} aria-label={ariaLabel ?? (typeof title === 'string' ? title : undefined)}>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-fg">{title}</h2>
          {description ? <p className="mt-1 text-xs text-fg-muted">{description}</p> : null}
        </div>
        {actions}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

/** A note under a field or a section ("from the index", a currency mismatch). */
export function FieldNote({ tone = 'muted', children, testId }: { tone?: 'muted' | 'warn' | 'error'; children: ReactNode; testId?: string }) {
  const cls = { muted: 'text-fg-muted', warn: 'text-warn', error: 'text-error' }[tone];
  return (
    <p className={`text-xs ${cls}`} data-testid={testId} role={tone === 'error' ? 'alert' : undefined}>
      {children}
    </p>
  );
}

/** A read-only value laid out like a control (currency from the index, …). */
export function ReadOnlyValue({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <p className="flex min-h-[38px] items-center text-sm text-fg-secondary" data-testid={testId}>
      {children}
    </p>
  );
}

/** A checkbox laid out as a field control (same height as an input). */
export function CheckField({
  id,
  checked,
  onChange,
  children,
  disabled,
  testId,
}: {
  id?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <label className="flex min-h-[38px] items-center gap-2 text-sm text-fg-secondary" htmlFor={id}>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={e => onChange(e.target.checked)}
        className="rounded border-line-strong"
        data-testid={testId}
      />
      {children}
    </label>
  );
}

/** A select of plain string options. */
export function OptionSelect({
  id,
  value,
  options,
  onChange,
  labels,
  testId,
  disabled,
}: {
  id?: string;
  value: string;
  options: readonly string[];
  onChange: (value: string) => void;
  labels?: Record<string, string>;
  testId?: string;
  disabled?: boolean;
}) {
  const list = options.includes(value) || !value ? options : [value, ...options];
  return (
    <select id={id} value={value} onChange={e => onChange(e.target.value)} className={inputClass} data-testid={testId} disabled={disabled}>
      {list.map(o => (
        <option key={o} value={o}>
          {labels?.[o] ?? o}
        </option>
      ))}
    </select>
  );
}

/**
 * The page grid: the inputs (pricing context, trade sections, price bar) on
 * the left, the results panel on the right (it stays in view while the
 * inputs scroll), full-width detail (flows, charts) underneath.
 */
export function TradeLayout({ inputs, results, detail }: { inputs: ReactNode; results: ReactNode; detail?: ReactNode }) {
  return (
    <div className="grid grid-cols-12 gap-4" data-testid="trade-layout">
      <div className="col-span-12 space-y-4 xl:col-span-8" data-testid="trade-inputs">
        {inputs}
      </div>
      <div className="col-span-12 xl:col-span-4" data-testid="trade-results">
        <div className="space-y-4 xl:sticky xl:top-24">{results}</div>
      </div>
      {detail ? (
        <div className="col-span-12 space-y-4" data-testid="trade-detail">
          {detail}
        </div>
      ) : null}
    </div>
  );
}
