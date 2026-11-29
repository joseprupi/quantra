import { formatTimestamp } from '../../../lib/time';
import type { OptionSheetSummary } from '../../../lib/api/optionSheets';

export function fmtNum(v: number | null | undefined, digits: number): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** A timestamp in the browser's local time, with the zone named. */
export function fmtDateTime(iso: string | null | undefined): string {
  return formatTimestamp(iso);
}

export const pct = (r: number) => `${Number((r * 100).toFixed(4))}%`;

export function matchesSearch(s: OptionSheetSummary, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return [s.name, s.underlying_id, s.as_of_date, s.kind, s.provenance?.source ?? '', s.provenance?.note ?? '']
    .some((v) => String(v).toLowerCase().includes(q));
}
