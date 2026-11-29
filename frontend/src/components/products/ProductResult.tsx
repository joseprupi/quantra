import type { ReactNode } from 'react';
import PricingErrorCard from './PricingErrorCard';
import type { PricingErrorInfo } from '../../lib/quantra-types';
import { SnapshotLinkChip } from '../portfolio/SnapshotChips';
import type { PricedSnapshot } from './MarketSnapshotSelect';

export interface ResultMetric {
  label: string;
  /** Formatted value with its unit ("3.1250 %", "12.5 bp", "1,234.56 EUR"). */
  value: string;
  testId?: string;
}

interface ProductResultProps {
  loading: boolean;
  error: string | null;
  errorInfo?: PricingErrorInfo;
  durationMs?: number;
  /** True when a result is shown. */
  hasResult: boolean;
  /** What to do before the first price ("Set the swap inputs and click Price."). */
  emptyHint: string;
  /** The NPV, formatted with its currency or unit. */
  npv: string;
  /** What the NPV means and its sign ("To the payer of the fixed rate; positive = asset."). */
  npvNote: string;
  /** Second-tier figures with units. */
  metrics?: ResultMetric[];
  /** Anything else under the figures (leg values, notes). */
  details?: ReactNode;
  /** Cash flows (rendered in their own card under the results; trade pages put them in the detail row instead). */
  flows?: ReactNode;
  /** The market snapshot the result was priced with (chip + link). */
  snapshot?: PricedSnapshot | null;
}

/**
 * The results panel every product uses: a loading state, the error card,
 * an empty hint, then one card with the title, the NPV with its currency and
 * sign convention, the other figures with their units (one KPI grid), and
 * product details underneath. The timing, request id and trace link of the
 * run are on the price bar.
 */
export default function ProductResult({
  loading,
  error,
  errorInfo,
  durationMs,
  hasResult,
  emptyHint,
  npv,
  npvNote,
  metrics = [],
  details,
  flows,
  snapshot,
}: ProductResultProps) {
  if (loading) {
    return (
      <div className="rounded-xl border border-line bg-surface-raised p-6" role="status">
        <div className="flex items-center justify-center py-8">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-accent" />
          <span className="ml-3 text-sm text-fg-muted">Pricing…</span>
        </div>
      </div>
    );
  }
  if (error) return <PricingErrorCard error={error} info={errorInfo} durationMs={durationMs} />;
  if (!hasResult) {
    return (
      <div className="rounded-xl border border-dashed border-line-strong bg-surface-raised p-6 text-center" data-testid="pricing-empty">
        <p className="text-sm font-medium text-fg">No price yet</p>
        <p className="mt-1 text-sm text-fg-muted">{emptyHint}</p>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-line bg-surface-raised p-5" data-testid="pricing-results" aria-label="Pricing results">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-fg">Pricing results</h2>
        </div>
        {snapshot ? (
          <div className="mb-3">
            <SnapshotLinkChip id={snapshot.id} name={snapshot.name} asOf={snapshot.as_of} />
          </div>
        ) : null}
        <div className="mb-4 rounded-lg bg-surface-sunken p-3">
          <p className="mb-1 text-xs text-fg-muted">NPV</p>
          <p className="break-all font-mono text-xl font-semibold text-fg" data-testid="result-npv">
            {npv}
          </p>
          <p className="mt-1 text-xs text-fg-muted" data-testid="result-npv-note">
            {npvNote}
          </p>
        </div>
        {metrics.length > 0 ? (
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {metrics.map(m => (
              <div key={m.label} className="rounded-lg bg-surface-sunken p-3">
                <dt className="text-xs text-fg-muted">{m.label}</dt>
                <dd className="mt-0.5 break-all font-mono text-sm font-semibold text-fg" data-testid={m.testId}>
                  {m.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {details ? <div className="mt-4 text-sm text-fg-secondary">{details}</div> : null}
      </section>
      {flows ? (
        <section className="rounded-xl border border-line bg-surface-raised p-5" aria-label="Cash flows">
          <h2 className="mb-3 text-sm font-semibold text-fg">Cash flows</h2>
          {flows}
        </section>
      ) : null}
    </div>
  );
}
