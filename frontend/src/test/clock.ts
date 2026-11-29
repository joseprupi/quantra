// Fixed clocks for date tests. The two instants straddle UTC midnight from
// both sides, so in any time zone with a non-zero offset at least one of them
// falls on a different local calendar day than its UTC day (the case that
// broke "today" tests in the evening in the Americas).
import { vi } from 'vitest';

/** 03:30 UTC (still the previous evening west of UTC) and 20:30 UTC (already the next morning east of UTC). */
export const CLOCKS = ['2026-11-18T03:30:00Z', '2026-11-17T20:30:00Z'] as const;

/** The local calendar date of `iso`, computed independently of the code under test. */
export function expectedLocalDate(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

/** Run `body` with the clock fixed at each instant (only Date is faked: promises and timers stay real). */
export async function atEachClock(body: (iso: string) => void | Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (const iso of CLOCKS) {
      vi.setSystemTime(new Date(iso));
      await body(iso);
    }
  } finally {
    vi.useRealTimers();
  }
}
