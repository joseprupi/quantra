import { downloadCsv } from './productFormat';

/** One column of a cash-flow table: API key, header label and number format. */
export interface FlowColumn {
  key: string;
  label: string;
  kind: 'text' | 'date' | 'rate' | 'amount' | 'factor';
}

export const SWAP_FLOW_COLUMNS: FlowColumn[] = [
  { key: 'payment_date', label: 'Payment date', kind: 'date' },
  { key: 'accrual_start_date', label: 'Accrual start', kind: 'date' },
  { key: 'accrual_end_date', label: 'Accrual end', kind: 'date' },
  { key: 'fixing_date', label: 'Fixing date', kind: 'date' },
  { key: 'index_fixing', label: 'Index fixing (%)', kind: 'rate' },
  { key: 'spread', label: 'Spread (bp)', kind: 'rate' },
  { key: 'rate', label: 'Rate (%)', kind: 'rate' },
  { key: 'amount', label: 'Amount', kind: 'amount' },
  { key: 'discount', label: 'Discount factor', kind: 'factor' },
  { key: 'present_value', label: 'Present value', kind: 'amount' },
];

function cell(value: unknown, col: FlowColumn): string {
  if (value === undefined || value === null || value === '') return '';
  if (col.kind === 'date' || col.kind === 'text') return String(value);
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
  if (col.kind === 'amount') return value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (col.kind === 'factor') return value.toFixed(6);
  // Rates arrive as decimals: percent, spreads in basis points.
  if (col.key === 'spread') return (value * 10_000).toFixed(2);
  return (value * 100).toFixed(4);
}

interface CashFlowsTableProps {
  flows: Array<Record<string, unknown>>;
  columns?: FlowColumn[];
  /** CSV file name (without extension). */
  fileName: string;
}

/** Cash flows with readable headers, units in the header, and a CSV download of the raw values. */
/**
 * The value of a flow in a column. A coupon without a fixing date is not
 * indexed (a fixed coupon): the API fills its index fixing and spread with
 * 0, which are not values, so they read as empty.
 */
export function flowValue(f: Record<string, unknown>, key: string): unknown {
  if ((key === 'index_fixing' || key === 'spread') && 'fixing_date' in f && (f.fixing_date === null || f.fixing_date === '')) return undefined;
  return f[key];
}

export default function CashFlowsTable({ flows, columns = SWAP_FLOW_COLUMNS, fileName }: CashFlowsTableProps) {
  const has = (v: unknown) => v !== undefined && v !== null && v !== '';
  const shown = columns.filter(c => flows.some(f => has(flowValue(f, c.key))));
  if (flows.length === 0) return <p className="text-xs text-fg-muted py-2">No cash flows returned.</p>;
  return (
    <div>
      <div className="flex justify-end mb-2">
        <button
          type="button"
          onClick={() =>
            downloadCsv(
              `${fileName}.csv`,
              shown.map(c => c.key),
              flows.map(f => shown.map(c => flowValue(f, c.key))),
            )
          }
          className="px-3 py-1.5 text-xs border border-line-strong rounded-lg hover:bg-surface-sunken"
        >
          Download CSV
        </button>
      </div>
      <div className="overflow-auto max-h-80">
        <table className="w-full text-xs">
          <thead className="text-fg-muted sticky top-0 bg-surface-raised">
            <tr>
              {shown.map(c => (
                <th key={c.key} className={`py-1 px-1 whitespace-nowrap ${c.kind === 'date' || c.kind === 'text' ? 'text-left' : 'text-right'}`}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="font-mono">
            {flows.map((f, i) => (
              <tr key={i} className="border-t border-line-subtle">
                {shown.map(c => (
                  <td key={c.key} className={`py-1 px-1 whitespace-nowrap ${c.kind === 'date' || c.kind === 'text' ? 'text-left' : 'text-right'}`}>
                    {cell(flowValue(f, c.key), c)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
