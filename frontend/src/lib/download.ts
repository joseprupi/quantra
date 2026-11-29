import { localIsoDate } from './time';

/** Save a JSON value as a file in the browser. */
export function downloadJson(filename: string, value: unknown): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** "<what>-YYYY-MM-DD.json" (local date). */
export function datedFileName(what: string): string {
  return `${what}-${localIsoDate()}.json`;
}

/** A file name from an entity name. */
export function slugFileName(name: string, fallback = 'export'): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${slug || fallback}.json`;
}
