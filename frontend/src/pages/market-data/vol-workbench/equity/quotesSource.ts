// Where the Quotes step opens: the source tab (remembered as a UI preference
// in localStorage) and the licensed-table selection carried in the URL
// (`?underlying=&quote_date=&root=&snapshot=`, written by Market Data →
// Option sheets → "Open in Vol Workbench").

export type QuotesTab = 'saved' | 'table' | 'paste';

export const QUOTES_TAB_KEY = 'quantra.ui.volWorkbench.quotesTab';

export function readQuotesTab(): QuotesTab | null {
  try {
    const v = window.localStorage.getItem(QUOTES_TAB_KEY);
    return v === 'saved' || v === 'table' || v === 'paste' ? v : null;
  } catch {
    return null;
  }
}

export function writeQuotesTab(tab: QuotesTab): void {
  try {
    window.localStorage.setItem(QUOTES_TAB_KEY, tab);
  } catch {
    // storage unavailable: the choice lasts for this page only
  }
}

/**
 * The tab to open once both sources answered. `?sheet=` always opens the
 * saved sheets, a table selection in the URL the table (when it answered);
 * then the remembered tab when it is offered; then the saved sheets when any
 * exist, else the table, else paste.
 */
export function initialQuotesTab(o: {
  sheetParam: boolean;
  tableParam: boolean;
  remembered: QuotesTab | null;
  savedCount: number;
  tableAvailable: boolean;
}): QuotesTab {
  if (o.sheetParam) return 'saved';
  if (o.tableParam && o.tableAvailable) return 'table';
  if (o.remembered && (o.remembered !== 'table' || o.tableAvailable)) return o.remembered;
  if (o.savedCount > 0) return 'saved';
  return o.tableAvailable ? 'table' : 'paste';
}

export interface TableParams {
  underlying: string;
  quoteDate?: string;
  root?: string;
  snapshot?: 'eod' | '1545';
}

export function readTableParams(params: URLSearchParams): TableParams | null {
  const underlying = params.get('underlying');
  if (!underlying) return null;
  const snap = params.get('snapshot');
  return {
    underlying,
    quoteDate: params.get('quote_date') ?? undefined,
    root: params.get('root') ?? undefined,
    snapshot: snap === 'eod' || snap === '1545' ? snap : undefined,
  };
}

/** The workbench URL that opens the Quotes step on a licensed-table selection. */
export function workbenchTableUrl(p: TableParams): string {
  const q = new URLSearchParams({ area: 'equity', underlying: p.underlying });
  if (p.quoteDate) q.set('quote_date', p.quoteDate);
  if (p.root) q.set('root', p.root);
  q.set('snapshot', p.snapshot ?? 'eod');
  return `/vol-workbench?${q.toString()}`;
}
