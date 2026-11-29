import { forwardRef, useEffect, useId, useRef, useState, type InputHTMLAttributes } from 'react';
import {
  UNIT_SCALE,
  formatDisplay,
  fromDisplay,
  parseNumberText,
  unitLabel,
  type DisplayUnit,
} from '../../lib/units';

/**
 * NumberField: the one numeric input of the portal.
 *
 * Contract
 * - `value` is the STORED number (the API's decimal: 0.0425 for 4.25 %), or
 *   `null` when the field is empty.
 * - `unit` decides what the user sees and types: `"%"` shows value × 100,
 *   `"bp"` value × 10 000, `""` the value itself. Pass `scale` only when the
 *   stored number is already in the display unit (`scale={1}` with `unit="%"`
 *   for a value held in percent).
 * - While the field has focus the text is exactly what the user typed: the
 *   component never rewrites it on a keystroke, so "2.0" stays "2.0" and the
 *   next "5" gives 2.05.
 * - `onChange` fires on every keystroke that leaves a complete number
 *   (with the stored value), and with `null` when the field is emptied.
 *   Partial text ("-", ".", "1e") and invalid text fire nothing; invalid text
 *   is marked `aria-invalid` and explained under the field.
 * - On blur the text is rewritten to the canonical form of the value the
 *   parent holds (no float noise, no trailing zeros); invalid text reverts,
 *   and a parent that refused an empty field (kept its number) shows it again.
 * - `integer` accepts whole numbers only (day counts, tenors).
 * - A new `value` from the parent replaces the text only when it differs from
 *   what the field last reported, so a parent re-render never fights the
 *   cursor.
 */
export interface NumberFieldProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'size'> {
  value: number | null | undefined;
  onChange: (value: number | null) => void;
  unit?: DisplayUnit;
  /** Stored value × scale = displayed value. Defaults from `unit`. */
  scale?: number;
  /** Round the text written back on blur to this many decimals (display units). */
  maxDecimals?: number;
  /** Bounds in DISPLAY units; outside them the field shows a message (the value is still reported). */
  min?: number;
  max?: number;
  /** Extra check on the stored value; return a message to show, or null. */
  warn?: (value: number) => string | null;
  /** Show the validation message under the field (default true). */
  showMessage?: boolean;
  /** Only whole numbers are accepted. */
  integer?: boolean;
  /** Classes for the <input>. */
  inputClassName?: string;
  /** Classes for the wrapper. */
  className?: string;
  size?: 'sm' | 'md';
}

const BASE_INPUT =
  'w-full bg-surface-raised border rounded-lg text-fg focus:outline-none transition-colors tabular-nums';

const NumberField = forwardRef<HTMLInputElement, NumberFieldProps>(function NumberField(
  {
    value,
    onChange,
    unit = '',
    scale,
    maxDecimals,
    min,
    max,
    warn,
    showMessage = true,
    integer = false,
    inputClassName,
    className,
    size = 'md',
    onBlur,
    onFocus,
    id,
    disabled,
    ...rest
  },
  ref,
) {
  const factor = scale ?? UNIT_SCALE[unit];
  const stored = value ?? null;
  const [text, setText] = useState(() => formatDisplay(stored, factor, maxDecimals));
  const [invalid, setInvalid] = useState(false);
  // The stored value this field last reported (or was last given). A prop
  // that equals it is our own echo and must not touch the text.
  const lastValue = useRef<number | null>(stored);
  const autoId = useId();
  const inputId = id ?? autoId;
  const messageId = `${inputId}-message`;

  useEffect(() => {
    const same =
      stored === lastValue.current ||
      (stored !== null && lastValue.current !== null && Object.is(stored, lastValue.current));
    if (same) return;
    lastValue.current = stored;
    setText(formatDisplay(stored, factor, maxDecimals));
    setInvalid(false);
  }, [stored, factor, maxDecimals]);

  const handleText = (next: string) => {
    setText(next);
    const parsed = parseNumberText(next, unit);
    if (parsed.kind === 'invalid' || (integer && parsed.kind === 'number' && !Number.isInteger(parsed.value))) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed.kind === 'partial') return;
    const nextValue = parsed.kind === 'empty' ? null : fromDisplay(parsed.value, factor);
    if (nextValue === lastValue.current) return;
    lastValue.current = nextValue;
    onChange(nextValue);
  };

  const handleBlur = (event: React.FocusEvent<HTMLInputElement>) => {
    setInvalid(false);
    // Show what the parent holds: a parent may refuse an empty value and keep
    // the previous number.
    lastValue.current = stored;
    setText(formatDisplay(stored, factor, maxDecimals));
    onBlur?.(event);
  };

  let message: string | null = null;
  if (invalid) {
    message = integer ? 'Enter a whole number' : unit ? `Enter a number in ${unitLabel(unit)}` : 'Enter a number';
  } else if (lastValue.current !== null) {
    const shown = lastValue.current * factor;
    if (min !== undefined && shown < min) message = `Below the minimum (${min}${unit ? ` ${unit}` : ''})`;
    else if (max !== undefined && shown > max) message = `Above the maximum (${max}${unit ? ` ${unit}` : ''})`;
    else if (warn) message = warn(lastValue.current);
  }

  const padding = size === 'sm' ? 'px-2 py-1 text-xs' : 'px-3 py-2 text-sm';
  const border = message ? 'border-[var(--warn-border,#d97706)]' : 'border-line-strong focus:border-accent';
  const unitPad = unit ? (unit === 'bp' ? 'pr-9' : 'pr-7') : '';

  return (
    <div className={className ?? 'w-full'}>
      <div className="relative">
        <input
          {...rest}
          ref={ref}
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          value={text}
          aria-invalid={invalid || undefined}
          aria-describedby={message && showMessage ? messageId : rest['aria-describedby']}
          onFocus={onFocus}
          onChange={event => handleText(event.target.value)}
          onBlur={handleBlur}
          className={inputClassName ?? `${BASE_INPUT} ${padding} ${border} ${unitPad} text-right`}
        />
        {unit ? (
          <span
            className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-xs text-fg-muted"
            aria-hidden="true"
          >
            {unit}
          </span>
        ) : null}
      </div>
      {message && showMessage ? (
        <p id={messageId} className="mt-1 text-xs text-[var(--warn-text,#b45309)]" role={invalid ? 'alert' : undefined}>
          {message}
        </p>
      ) : null}
    </div>
  );
});

export default NumberField;
