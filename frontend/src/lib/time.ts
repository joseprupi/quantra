/**
 * Dates and times shown to people: always in the browser's local time zone,
 * with the zone named when a time of day is shown.
 */

/** The local calendar date as YYYY-MM-DD (not the UTC date). */
export function localIsoDate(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Today in the user's calendar (local time zone): the one notion of "today" in the portal. */
export function todayIso(): string {
  return localIsoDate();
}

/** The local calendar date `days` days from today (negative = past). */
export function localIsoDateInDays(days: number, from: Date = new Date()): string {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + days);
  return localIsoDate(d);
}

/** The local calendar date `years` years from today (29 Feb rolls to 1 Mar). */
export function localIsoDateInYears(years: number, from: Date = new Date()): string {
  const d = new Date(from.getFullYear() + years, from.getMonth(), from.getDate());
  return localIsoDate(d);
}

function zoneName(date: Date): string {
  try {
    const part = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
      .formatToParts(date)
      .find(p => p.type === 'timeZoneName');
    return part?.value ?? '';
  } catch {
    return '';
  }
}

/** "14:32" in local time. */
export function formatLocalTime(date: Date): string {
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** "2026-11-16 14:32 CET" for an ISO timestamp from the API ("—" when missing or invalid). */
export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const zone = zoneName(date);
  return `${localIsoDate(date)} ${formatLocalTime(date)}${zone ? ` ${zone}` : ''}`;
}
