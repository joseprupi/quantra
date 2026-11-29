// Cash flows / observations of a priced trade: one card, Leg tabs when the
// trade has legs, then the table. The table is the shared `CashFlowsTable`
// unless the product renders its own (commodity flows expand to pricing days).
import { useState, type ReactNode } from 'react';
import CashFlowsTable, { type FlowColumn } from '../CashFlowsTable';
import { TradeSection } from './layout';

export interface FlowsLeg {
  key: string;
  label: string;
  flows: Array<Record<string, unknown>>;
  columns?: FlowColumn[];
}

export default function FlowsCard({
  title = 'Cash flows',
  legs,
  fileName,
  renderTable,
  activeKey,
  onActiveKey,
}: {
  title?: string;
  legs: FlowsLeg[];
  /** CSV file name (without extension); the leg key is appended. */
  fileName: string;
  /** Render a product-specific table for a leg instead of `CashFlowsTable`. */
  renderTable?: (leg: FlowsLeg, index: number) => ReactNode;
  /** Controlled tab (optional). */
  activeKey?: string;
  onActiveKey?: (key: string) => void;
}) {
  const [own, setOwn] = useState(legs[0]?.key ?? '');
  const current = activeKey ?? own;
  const setCurrent = onActiveKey ?? setOwn;
  const index = Math.max(0, legs.findIndex(l => l.key === current));
  const leg = legs[index];
  if (!leg) return null;
  return (
    <TradeSection
      title={title}
      ariaLabel="Cash flows"
      testId="flows-card"
      actions={
        legs.length > 1 ? (
          <div className="flex gap-2" role="tablist" aria-label="Legs">
            {legs.map((l, i) => (
              <button
                key={l.key}
                type="button"
                role="tab"
                aria-selected={i === index}
                onClick={() => setCurrent(l.key)}
                className={`rounded-lg px-3 py-1.5 text-xs ${i === index ? 'bg-accent text-accent-fg' : 'border border-line-strong text-fg-secondary hover:bg-surface-sunken'}`}
                data-testid={`flows-tab-${i + 1}`}
              >
                {l.label}
              </button>
            ))}
          </div>
        ) : undefined
      }
    >
      {renderTable ? renderTable(leg, index) : <CashFlowsTable flows={leg.flows} columns={leg.columns} fileName={`${fileName}-${leg.key}`} />}
    </TradeSection>
  );
}
