import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { HIDE_EXTRAPOLATION_KEY, readHideExtrapolation, useHideExtrapolation, volAxisMax } from './extrapolationPref';

afterEach(() => localStorage.clear());

describe('hide-extrapolation preference', () => {
  it('defaults to shown (false) and remembers the choice', () => {
    expect(readHideExtrapolation()).toBe(false);
    const { result } = renderHook(() => useHideExtrapolation());
    expect(result.current[0]).toBe(false);
    act(() => result.current[1](true));
    expect(result.current[0]).toBe(true);
    expect(localStorage.getItem(HIDE_EXTRAPOLATION_KEY)).toBe('true');
    // a new mount reads it back
    expect(renderHook(() => useHideExtrapolation()).result.current[0]).toBe(true);
    act(() => result.current[1](false));
    expect(readHideExtrapolation()).toBe(false);
  });
});

describe('volAxisMax', () => {
  it('max(fitted × 1.1, extrapolated max), capped at 3 × fitted', () => {
    expect(volAxisMax(0.3, null)).toEqual({ max: 0.3 * 1.1, capped: false });
    expect(volAxisMax(0.3, 0.31).max).toBeCloseTo(0.33, 12);
    expect(volAxisMax(0.3, 0.6)).toEqual({ max: 0.6, capped: false });
    expect(volAxisMax(0.3, 0.9)).toEqual({ max: 0.9, capped: false });
    const c = volAxisMax(0.3, 1.5);
    expect(c.capped).toBe(true);
    expect(c.max).toBeCloseTo(0.9, 12);
  });
});
