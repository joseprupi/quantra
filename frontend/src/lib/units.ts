/**
 * Display units for numeric inputs.
 *
 * The API speaks decimals everywhere (a 4.25 % rate is `0.0425`, a 15 bp
 * spread is `0.0015`). The portal shows and accepts rates in percent and
 * spreads in basis points. Every conversion between the two goes through
 * this module so that one rule decides how a typed number becomes a stored
 * one.
 */

export type DisplayUnit = '%' | 'bp' | '';

/** Factor from a stored decimal to the displayed number for each unit. */
export const UNIT_SCALE: Record<DisplayUnit, number> = {
  '%': 100,
  bp: 10_000,
  '': 1,
};

/**
 * Round away binary floating-point noise (0.1 * 3 = 0.30000000000000004)
 * while keeping every digit a person could have typed.
 */
export function cleanFloat(value: number): number {
  if (!Number.isFinite(value)) return value;
  if (value === 0) return 0;
  return Number.parseFloat(value.toPrecision(12));
}

/** Stored decimal → number shown in the field. */
export function toDisplay(value: number, scale: number): number {
  return cleanFloat(value * scale);
}

/** Number typed in the field → stored decimal. */
export function fromDisplay(display: number, scale: number): number {
  return cleanFloat(display / scale);
}

/** Text shown for a stored value (no exponent for ordinary magnitudes). */
export function formatDisplay(value: number | null | undefined, scale: number, maxDecimals?: number): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '';
  let shown = toDisplay(value, scale);
  if (maxDecimals !== undefined) {
    const factor = 10 ** maxDecimals;
    shown = Math.round(shown * factor) / factor;
  }
  const text = String(shown);
  if (!/e/i.test(text)) return text;
  // Very small or large magnitudes: write them out in full.
  return shown.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
}

export type ParsedNumberText =
  | { kind: 'empty' }
  | { kind: 'partial' }
  | { kind: 'invalid' }
  | { kind: 'number'; value: number };

const COMPLETE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const PARTIAL = /^[+-]?(\d*\.?\d*)([eE][+-]?)?$/;

/**
 * Parse what is in a number field right now. A unit suffix the user typed
 * ("4.25%", "15 bp") is accepted when it matches the field's unit. Spaces
 * and thousands separators written as "_" or "'" are ignored; a comma is not
 * accepted because "1,005" is ambiguous between locales.
 */
export function parseNumberText(raw: string, unit: DisplayUnit = ''): ParsedNumberText {
  let text = raw.trim().replace(/[\s_']/g, '');
  if (unit === '%' && text.endsWith('%')) text = text.slice(0, -1);
  if (unit === 'bp' && /bps?$/i.test(text)) text = text.replace(/bps?$/i, '');
  if (text === '') return { kind: 'empty' };
  if (COMPLETE.test(text)) {
    const value = Number.parseFloat(text);
    return Number.isFinite(value) ? { kind: 'number', value } : { kind: 'invalid' };
  }
  if (PARTIAL.test(text)) return { kind: 'partial' };
  return { kind: 'invalid' };
}

/** Human label for a unit, used in field labels and hints. */
export function unitLabel(unit: DisplayUnit): string {
  if (unit === '%') return 'percent';
  if (unit === 'bp') return 'basis points';
  return '';
}
