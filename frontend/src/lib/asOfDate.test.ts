import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAsOfDate } from './asOfDate';
import { atEachClock, expectedLocalDate } from '../test/clock';

// getAsOfDate() is the single shared source of truth every pricing form reads
// (via useAsOfDate) for its INITIAL As-Of. These tests pin the fresh-user
// default-selection precedence: a saved localStorage value always wins, then
// the optional self-hosted `defaultAsOf` override, then "today".

const KEY = 'quantra_as_of_date';

type Cfg = { defaultAsOf?: string | null };
function setConfig(cfg: Cfg | undefined): void {
  const g = globalThis as unknown as { __QUANTRA_CONFIG__?: Cfg };
  if (cfg === undefined) delete g.__QUANTRA_CONFIG__;
  else g.__QUANTRA_CONFIG__ = cfg;
}

describe('asOfDate.getAsOfDate default selection', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    localStorage.clear();
    setConfig(undefined);
  });

  it('fresh user (no saved value), no override => today in the user\'s calendar (dev server)', async () => {
    await atEachClock(iso => {
      setConfig(undefined);
      expect(getAsOfDate()).toBe(expectedLocalDate(iso));
      setConfig({}); // self-hosted with defaultAsOf absent
      expect(getAsOfDate()).toBe(expectedLocalDate(iso));
    });
  });

  it('fresh user (no saved value) + self-hosted defaultAsOf => the override', () => {
    setConfig({ defaultAsOf: '2025-01-15' });
    expect(getAsOfDate()).toBe('2025-01-15');
  });

  it('a saved value always wins over the defaultAsOf override', () => {
    localStorage.setItem(KEY, '2024-06-30');
    setConfig({ defaultAsOf: '2025-01-15' });
    expect(getAsOfDate()).toBe('2024-06-30');
  });

  it('malformed defaultAsOf falls back to today (never a garbage date)', async () => {
    await atEachClock(iso => {
      setConfig({ defaultAsOf: 'nope' });
      expect(getAsOfDate()).toBe(expectedLocalDate(iso));
    });
  });
});

describe('lastWeekdayOnOrBefore / defaultCurveReferenceDate', () => {
  it('rolls Saturday and Sunday back to Friday; weekdays unchanged', async () => {
    const { lastWeekdayOnOrBefore } = await import('./asOfDate');
    expect(lastWeekdayOnOrBefore('2026-11-07')).toBe('2026-11-06'); // Sat
    expect(lastWeekdayOnOrBefore('2026-11-08')).toBe('2026-11-06'); // Sun
    expect(lastWeekdayOnOrBefore('2026-11-09')).toBe('2026-11-09'); // Mon
    expect(lastWeekdayOnOrBefore('2026-11-06')).toBe('2026-11-06'); // Fri
  });

  it('new curves default to the global As-Of rolled to a weekday', async () => {
    const { defaultCurveReferenceDate, setAsOfDate } = await import('./asOfDate');
    setAsOfDate('2026-11-08');
    expect(defaultCurveReferenceDate()).toBe('2026-11-06');
    setAsOfDate('2026-11-04');
    expect(defaultCurveReferenceDate()).toBe('2026-11-04');
  });
});
