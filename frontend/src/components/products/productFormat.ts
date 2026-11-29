/** Number formatting shared by the product result cards. */

export function formatAmount(value: number | null | undefined, currency?: string, decimals = 2): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—';
  const text = value.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return currency ? `${text} ${currency}` : text;
}

/** A decimal rate shown in percent (0.0425 → "4.2500 %"). */
export function formatPercent(value: number | null | undefined, decimals = 4): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(decimals)} %`;
}

/** A decimal spread shown in basis points (0.0005 → "5.00 bp"). */
export function formatBp(value: number | null | undefined, decimals = 2): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—';
  return `${(value * 10_000).toFixed(decimals)} bp`;
}

/** A plain number with a fixed number of significant decimals. */
export function formatNumber(value: number | null | undefined, decimals = 4): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—';
  return value.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function csvCell(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function downloadCsv(fileName: string, header: string[], rows: unknown[][]): void {
  const csv = [header.map(csvCell).join(','), ...rows.map(r => r.map(csvCell).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
