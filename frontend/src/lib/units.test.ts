import { describe, expect, it } from 'vitest';
import { cleanFloat, formatDisplay, fromDisplay, parseNumberText, toDisplay } from './units';

describe('units', () => {
  it('converts percent and basis points without float noise', () => {
    expect(fromDisplay(2.05, 100)).toBe(0.0205);
    expect(toDisplay(0.0205, 100)).toBe(2.05);
    expect(fromDisplay(12.5, 10_000)).toBe(0.00125);
    expect(toDisplay(0.0012, 10_000)).toBe(12);
    expect(cleanFloat(0.1 + 0.2)).toBe(0.3);
  });

  it('formats small numbers without an exponent', () => {
    expect(formatDisplay(0.0000001, 1)).toBe('0.0000001');
    expect(formatDisplay(null, 100)).toBe('');
    expect(formatDisplay(0.031234, 100)).toBe('3.1234');
    expect(formatDisplay(0.031234, 100, 2)).toBe('3.12');
  });

  it('parses complete, partial and invalid text', () => {
    expect(parseNumberText('')).toEqual({ kind: 'empty' });
    expect(parseNumberText('-')).toEqual({ kind: 'partial' });
    expect(parseNumberText('.')).toEqual({ kind: 'partial' });
    expect(parseNumberText('1e')).toEqual({ kind: 'partial' });
    expect(parseNumberText('2.0')).toEqual({ kind: 'number', value: 2 });
    expect(parseNumberText('1e-3')).toEqual({ kind: 'number', value: 0.001 });
    expect(parseNumberText('1 000')).toEqual({ kind: 'number', value: 1000 });
    expect(parseNumberText('4.25%', '%')).toEqual({ kind: 'number', value: 4.25 });
    expect(parseNumberText('15bp', 'bp')).toEqual({ kind: 'number', value: 15 });
    expect(parseNumberText('4.25%')).toEqual({ kind: 'invalid' });
    expect(parseNumberText('1,5')).toEqual({ kind: 'invalid' });
    expect(parseNumberText('abc')).toEqual({ kind: 'invalid' });
  });
});
