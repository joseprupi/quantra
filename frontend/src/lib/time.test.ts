import { describe, expect, it } from 'vitest';
import { formatTimestamp, localIsoDate, localIsoDateInDays, localIsoDateInYears, todayIso } from './time';
import { CLOCKS, atEachClock, expectedLocalDate } from '../test/clock';

describe('time', () => {
  it('local date uses local fields, not UTC', () => {
    const d = new Date(2026, 10, 1, 0, 30); // 1 Nov 2026 00:30 local
    expect(localIsoDate(d)).toBe('2026-11-01');
  });
  it('formats API timestamps with the date in local time', () => {
    const iso = new Date(2026, 10, 16, 9, 5).toISOString();
    expect(formatTimestamp(iso).startsWith('2026-11-16')).toBe(true);
    expect(formatTimestamp(null)).toBe('—');
    expect(formatTimestamp('garbage')).toBe('garbage');
  });
});

// "Today" is the user's local calendar day everywhere in the portal.
describe('today in the user\'s calendar', () => {
  it('todayIso is the local date at every clock, also where it differs from the UTC date', async () => {
    await atEachClock(iso => {
      expect(todayIso()).toBe(expectedLocalDate(iso));
    });
    // In any zone with an offset, one of the clocks sits on another UTC day: the test exercises the difference.
    if (new Date(CLOCKS[0]).getTimezoneOffset() !== 0) {
      expect(CLOCKS.some(c => expectedLocalDate(c) !== c.slice(0, 10))).toBe(true);
    }
  });

  it('days and years ahead count in local days', async () => {
    await atEachClock(iso => {
      const local = expectedLocalDate(iso);
      const plus = (days: number) => {
        const d = new Date(`${local}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().slice(0, 10);
      };
      expect(localIsoDateInDays(0)).toBe(local);
      expect(localIsoDateInDays(90)).toBe(plus(90));
      expect(localIsoDateInDays(-1)).toBe(plus(-1));
      expect(localIsoDateInYears(5)).toBe(`${Number(local.slice(0, 4)) + 5}${local.slice(4)}`);
    });
  });
});
