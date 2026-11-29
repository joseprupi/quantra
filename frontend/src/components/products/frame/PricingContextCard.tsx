// The "Pricing context" card of every trade page: the As-Of (with "Follow
// workspace date"), the market snapshot, the pre-flight date check, and every
// market reference the pricing reads (curves, index curve, vol surface,
// credit curve, commodity curve, spot price), each a dated picker.
import type { ReactNode } from 'react';
import MarketSnapshotSelect from '../MarketSnapshotSelect';
import { Field, FieldGrid, TradeSection, inputClass } from './layout';
import type { TradeAsOf } from './useTradeAsOf';

export default function PricingContextCard({
  asOf,
  preflight,
  note,
  children,
  warnings,
}: {
  asOf: TradeAsOf;
  /** The pre-flight date check panel (null when there is nothing to say). */
  preflight?: ReactNode;
  /** A line under the date fields (e.g. why the As-Of moved). */
  note?: ReactNode;
  /** The market references, laid out on the card's field grid. */
  children?: ReactNode;
  /** Messages about the references (currency mismatch, …). */
  warnings?: ReactNode;
}) {
  const { snap } = asOf;
  const locked = snap.locked || asOf.follow;
  const title = snap.locked
    ? 'The As-Of of the chosen market snapshot'
    : asOf.follow
      ? 'Follows the workspace date in the header; untick “Follow workspace date” to give this trade its own date'
      : undefined;
  return (
    <TradeSection title="Pricing context" testId="pricing-context">
      <FieldGrid cols={3}>
        <Field
          label="As-Of date"
          htmlFor="trade-asof"
          aside={
            <label className="flex items-center gap-1.5 font-normal text-fg-secondary" data-trade-edit-ignore>
              <input
                type="checkbox"
                checked={asOf.follow}
                onChange={e => asOf.setFollow(e.target.checked)}
                className="h-3 w-3 rounded border-line-strong"
                data-testid="trade-asof-follow"
              />
              Follow workspace date
            </label>
          }
        >
          <div data-trade-edit-ignore>
            <input
              id="trade-asof"
              type="date"
              value={asOf.asOf}
              disabled={locked}
              title={title}
              onChange={e => asOf.setAsOf(e.target.value)}
              className={inputClass}
              data-testid="trade-asof"
            />
          </div>
        </Field>
        <MarketSnapshotSelect {...snap.selectProps} />
        {note ? <div className="self-center text-xs text-fg-muted sm:col-span-2 lg:col-span-1" data-testid="trade-asof-note">{note}</div> : null}
      </FieldGrid>
      {preflight ? <div data-testid="pricing-context-preflight">{preflight}</div> : null}
      {children ? <FieldGrid cols={2}>{children}</FieldGrid> : null}
      {warnings}
    </TradeSection>
  );
}
