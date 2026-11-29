// The lab's debounce: one call 600 ms after the LAST change, none on mount,
// none while disabled.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useDebouncedRun } from './useDebouncedRun';

describe('useDebouncedRun', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires once after the last change, not on mount', () => {
    const fn = vi.fn();
    const { rerender } = renderHook(({ v, on }) => useDebouncedRun(v, 600, on, fn), { initialProps: { v: 0, on: true } });
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
    rerender({ v: 1, on: true });
    vi.advanceTimersByTime(400);
    rerender({ v: 2, on: true });
    vi.advanceTimersByTime(400);
    rerender({ v: 3, on: true });
    vi.advanceTimersByTime(599);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('disabling cancels the pending call; it calls the latest fn', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(({ v, on, fn }) => useDebouncedRun(v, 600, on, fn), { initialProps: { v: 0, on: true, fn: first } });
    rerender({ v: 1, on: true, fn: first });
    rerender({ v: 1, on: false, fn: first });
    vi.advanceTimersByTime(2000);
    expect(first).not.toHaveBeenCalled();
    rerender({ v: 2, on: true, fn: first });
    rerender({ v: 2, on: true, fn: second });
    vi.advanceTimersByTime(600);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
