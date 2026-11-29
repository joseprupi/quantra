import { describe, expect, it } from 'vitest';
import { dateToTime, expiryTicks, expiryTimes, longDate, MAX_EXPIRY_TICKS, shortDate } from './expiryAxis';

const AS_OF = Date.UTC(2026, 10, 10); // 2026-11-10
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const act365 = (d: string) => (Date.parse(`${d}T00:00:00Z`) - AS_OF) / 86_400_000 / 365;

/** n expiries: weeklies first, then monthlies, then quarterlies (like a listed sheet). */
function sheetExpiries(n: number): Array<{ expiry: string; time: number }> {
  const out: string[] = [];
  let d = Date.UTC(2026, 10, 13);
  for (let i = 0; i < n; i++) {
    out.push(iso(d));
    d += (i < n / 2 ? 7 : i < (3 * n) / 4 ? 28 : 91) * 86_400_000;
  }
  return out.map((e) => ({ expiry: e, time: act365(e) }));
}

describe('expiry labels', () => {
  it('short on the axis, full in the hover', () => {
    expect(shortDate('2026-11-20')).toBe('20 Nov 26');
    expect(longDate('2027-01-15')).toBe('15 Jan 2027');
  });
});

describe('expiry ticks', () => {
  it.each([10, 40, 80])('at most %i → ≤ 8 tick labels at calendar boundaries, in time order', (n) => {
    const pts = sheetExpiries(n);
    const t = expiryTicks(pts);
    expect(t.tickvals.length).toBeGreaterThanOrEqual(2);
    expect(t.tickvals.length).toBeLessThanOrEqual(MAX_EXPIRY_TICKS);
    expect(t.ticktext).toHaveLength(t.tickvals.length);
    expect(t.dates).toHaveLength(t.tickvals.length);
    for (let i = 1; i < t.tickvals.length; i++) expect(t.tickvals[i]).toBeGreaterThan(t.tickvals[i - 1]);
    // Inside the expiry range.
    expect(t.dates[0] >= pts[0].expiry).toBe(true);
    expect(t.dates[t.dates.length - 1] <= pts[pts.length - 1].expiry).toBe(true);
    // Calendar boundaries: the 1st of a month, labelled "Mon YY".
    if (t.rule.startsWith('months')) {
      for (const d of t.dates) expect(d.endsWith('-01')).toBe(true);
      expect(t.ticktext[0]).toMatch(/^[A-Z][a-z]{2} \d{2}$/);
    }
  });

  it('picks quarterly / yearly steps on long ranges', () => {
    const long = [{ expiry: '2026-11-20', time: act365('2026-11-20') }, { expiry: '2031-12-19', time: act365('2031-12-19') }];
    const t = expiryTicks(long);
    expect(t.rule).toBe('months:12');
    expect(t.ticktext).toEqual(['Jan 27', 'Jan 28', 'Jan 29', 'Jan 30', 'Jan 31']);
    const mid = expiryTicks([{ expiry: '2026-11-20' }, { expiry: '2027-12-17' }], { asOf: '2026-11-10' });
    expect(mid.rule).toBe('months:2');
    expect(mid.ticktext).toEqual(['Jan 27', 'Mar 27', 'May 27', 'Jul 27', 'Sep 27', 'Nov 27']);
  });

  it('a range shorter than two month boundaries labels the expiries themselves', () => {
    const weeks = ['2026-11-13', '2026-11-20', '2026-11-27', '2026-12-04'].map((e) => ({ expiry: e, time: act365(e) }));
    const t = expiryTicks(weeks);
    expect(t.rule).toBe('expiries');
    expect(t.ticktext).toEqual(['13 Nov 26', '20 Nov 26', '27 Nov 26', '4 Dec 26']);
    expect(t.tickvals[1]).toBeCloseTo(act365('2026-11-20'), 12);
  });

  it('tick positions follow the engine times (piecewise linear between expiries)', () => {
    const pts = [{ expiry: '2026-12-01', time: 0.1 }, { expiry: '2027-01-31', time: 0.3 }];
    const f = dateToTime(pts);
    expect(f('2026-12-01')).toBeCloseTo(0.1, 12);
    expect(f('2026-12-31')).toBeCloseTo(0.1 + 0.2 * (30 / 61), 12);
    expect(expiryTimes(['2026-12-01', '2027-01-31', '2027-02-10'], pts)).toEqual([0.1, 0.3, 0.3 + 10 / 365]);
  });
});
