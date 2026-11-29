import ProductResult from './ProductResult';
import { formatAmount, formatNumber, formatPercent } from './productFormat';
import type { FlowColumn } from './CashFlowsTable';
import type { FlowsLeg } from './frame/FlowsCard';
import type { PricingErrorInfo } from '../../lib/quantra-types';
import type { PricedSnapshot } from './MarketSnapshotSelect';

interface FlowData {
  flow_type: string;
  flow: {
    amount?: number;
    date?: string;
    accrual_start_date?: string;
    accrual_end_date?: string;
    discount?: number;
    rate?: number;
    price?: number;
  };
}

export interface BondResultData {
  npv?: number;
  clean_price?: number;
  dirty_price?: number;
  accrued_amount?: number;
  yield?: number;
  accrued_days?: number;
  macaulay_duration?: number;
  modified_duration?: number;
  convexity?: number;
  bps?: number;
  flows?: FlowData[];
}

interface PricingResultsProps {
  loading: boolean;
  error: string | null;
  errorInfo?: PricingErrorInfo;
  result: BondResultData | null;
  durationMs?: number;
  /** Currency of the discount curve (shown with the amounts). */
  currency?: string;
  /** Face amount the bond was priced on. */
  faceAmount?: number;
  /** The market snapshot the result was priced with. */
  snapshot?: PricedSnapshot | null;
}

/** Bond cash flow columns (the flows of the fixed and the floating bond). */
export const BOND_FLOW_COLUMNS: FlowColumn[] = [
  { key: 'type', label: 'Type', kind: 'text' },
  { key: 'payment_date', label: 'Payment date', kind: 'date' },
  { key: 'accrual_start_date', label: 'Accrual start', kind: 'date' },
  { key: 'accrual_end_date', label: 'Accrual end', kind: 'date' },
  { key: 'rate', label: 'Rate (%)', kind: 'rate' },
  { key: 'amount', label: 'Amount', kind: 'amount' },
  { key: 'discount', label: 'Discount factor', kind: 'factor' },
];

/** The bond's flows as one leg of the shared flows card. */
export function bondFlowLegs(result: BondResultData | null): FlowsLeg[] {
  const flows = result?.flows ?? [];
  if (flows.length === 0) return [];
  return [
    {
      key: 'bond',
      label: 'Bond',
      columns: BOND_FLOW_COLUMNS,
      flows: flows.map(f => ({
        type: f.flow_type?.replace('Flow', ''),
        payment_date: f.flow.date || f.flow.accrual_end_date,
        accrual_start_date: f.flow.date ? f.flow.accrual_start_date : undefined,
        accrual_end_date: f.flow.date ? f.flow.accrual_end_date : undefined,
        rate: f.flow.rate,
        amount: f.flow.amount,
        discount: f.flow.discount,
      })),
    },
  ];
}

/** Bond results (fixed and floating) on the shared product result panel. */
export default function PricingResults({ loading, error, errorInfo, result, durationMs, currency, faceAmount, snapshot }: PricingResultsProps) {
  const face = faceAmount !== undefined ? faceAmount.toLocaleString() : 'the face amount';
  return (
    <ProductResult
      loading={loading}
      error={error}
      errorInfo={errorInfo}
      durationMs={durationMs}
      snapshot={snapshot}
      hasResult={Boolean(result)}
      emptyHint="Set the bond inputs and click Price."
      npv={formatAmount(result?.npv, currency, 4)}
      npvNote={`Value of the bond held long, for a face amount of ${face}${currency ? ` ${currency}` : ''}; clean and dirty prices are per 100 of face.`}
      metrics={[
        { label: 'Yield', value: formatPercent(result?.yield) },
        { label: 'Clean price (per 100)', value: formatNumber(result?.clean_price, 4) },
        { label: 'Dirty price (per 100)', value: formatNumber(result?.dirty_price, 4) },
        { label: 'Accrued amount', value: formatAmount(result?.accrued_amount, currency, 4) },
        ...(result?.macaulay_duration !== undefined ? [{ label: 'Macaulay duration (years)', value: formatNumber(result.macaulay_duration, 4) }] : []),
        ...(result?.modified_duration !== undefined ? [{ label: 'Modified duration (years)', value: formatNumber(result.modified_duration, 4) }] : []),
        ...(result?.convexity !== undefined ? [{ label: 'Convexity', value: formatNumber(result.convexity, 4) }] : []),
      ]}
    />
  );
}
