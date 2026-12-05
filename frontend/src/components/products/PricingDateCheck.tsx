// Pre-flight date check shared by every product page.
//
// Before a page calls price, the As-Of is compared with the date of every
// selected curve / curve set / vol surface (lib/dateCoherence):
//   - anything dated AFTER the As-Of holds the price click and shows an inline
//     message naming the entity and its date, with "Set As-Of to <date>" and
//     "Price anyway" (which sends the request as before, so the backend's
//     typed 422 is shown as today);
//   - an inline-rate curve dated more than a year before the As-Of shows a
//     soft note (no block);
//   - a tenor-based curve (or curve set) dated after the As-Of prices (the
//     API rebuilds it at the As-Of) but a warning says so before the click,
//     with "Set As-Of to <date>" to price on the curve's own date.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { checkPricingDates, type DatedEntity, type PricingDateCheck as Check } from '../../lib/dateCoherence';

export interface PricingPreflight {
  /** Call instead of the page's price handler. */
  requestPrice: () => void;
  /** The check result for the current inputs. */
  check: Check;
  /** The inline message (null when there is nothing to say). */
  panel: JSX.Element | null;
  /** True while an input is dated after the As-Of (or prices only on another date). */
  blocked: boolean;
  /** Why Price is disabled while blocked (the panel offers "Set As-Of" and "Price anyway"). */
  heldReason: string | null;
}

export function usePricingPreflight({
  asOf,
  entities,
  onSetAsOf,
  price,
}: {
  asOf: string;
  entities: Array<DatedEntity | null | undefined>;
  onSetAsOf: (date: string) => void;
  price: () => void | Promise<void>;
}): PricingPreflight {
  const key = JSON.stringify(entities);
  const check = useMemo(() => checkPricingDates(asOf, entities), [asOf, key]);
  const [held, setHeld] = useState(false);
  const blocked = check.after.length > 0 || (check.mismatch?.length ?? 0) > 0;
  useEffect(() => {
    if (!blocked) setHeld(false);
  }, [blocked]);

  const requestPrice = useCallback(() => {
    if (blocked) {
      setHeld(true);
      return;
    }
    void price();
  }, [blocked, price]);

  const priceAnyway = useCallback(() => {
    setHeld(false);
    void price();
  }, [price]);

  const panel =
    blocked || check.stale.length > 0 || (check.anchoredAfter?.length ?? 0) > 0 ? (
      <PricingDateCheckPanel
        check={check}
        asOf={asOf}
        held={held}
        onSetAsOf={(d) => {
          setHeld(false);
          onSetAsOf(d);
        }}
        onPriceAnyway={priceAnyway}
      />
    ) : null;

  const heldReason = blocked
    ? check.after.length > 0
      ? `An input is dated after the As-Of ${asOf}: set the As-Of, or use “Price anyway”, in the pricing context.`
      : `An input prices only on its own date, not on the As-Of ${asOf}: set the As-Of, or use “Price anyway”, in the pricing context.`
    : null;

  return { requestPrice, check, panel, blocked, heldReason };
}

export function PricingDateCheckPanel({
  check,
  asOf,
  held,
  onSetAsOf,
  onPriceAnyway,
}: {
  check: Check;
  asOf: string;
  held: boolean;
  onSetAsOf: (date: string) => void;
  onPriceAnyway: () => void;
}) {
  return (
    <div className="space-y-2">
      {(check.mismatch?.length ?? 0) > 0 && check.after.length === 0 && (
        <div
          role="alert"
          data-testid="pricing-date-check"
          className={`rounded-lg border px-3 py-2.5 text-xs ${held ? 'border-warn-line bg-warn-tint' : 'border-warn-line bg-warn-tint/60'}`}
        >
          <p className="font-medium text-warn">
            {check.mismatch!.length === 1 ? 'An input prices' : 'Inputs price'} only on its own date, not on the As-Of {asOf}
            {held ? ': pricing held.' : '.'}
          </p>
          <ul className="mt-1 space-y-0.5 text-warn">
            {check.mismatch!.map((e) => (
              <li key={`${e.kind}:${e.name}`} data-testid="pricing-date-check-item">
                {capitalise(e.kind)} “{e.name}” is dated {e.date}.
              </li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap gap-2">
            {check.suggestedAsOf ? (
              <button
                type="button"
                onClick={() => onSetAsOf(check.suggestedAsOf!)}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:bg-accent-hover"
              >
                Set As-Of to {check.suggestedAsOf}
              </button>
            ) : null}
            <button
              type="button"
              onClick={onPriceAnyway}
              className="rounded-md border border-warn-line bg-surface-raised px-3 py-1.5 text-xs font-medium text-warn hover:bg-warn-tint"
            >
              Price anyway
            </button>
          </div>
        </div>
      )}
      {check.after.length > 0 && (
        <div
          role="alert"
          data-testid="pricing-date-check"
          className={`rounded-lg border px-3 py-2.5 text-xs ${held ? 'border-warn-line bg-warn-tint' : 'border-warn-line bg-warn-tint/60'}`}
        >
          <p className="font-medium text-warn">
            {check.after.length === 1 ? 'An input is' : 'Inputs are'} dated after the As-Of {asOf}
            {held ? ': pricing held.' : '.'}
          </p>
          <ul className="mt-1 space-y-0.5 text-warn">
            {[...check.after, ...(check.mismatch ?? [])].map((e) => (
              <li key={`${e.kind}:${e.name}`} data-testid="pricing-date-check-item">
                {capitalise(e.kind)} “{e.name}” is dated {e.date}{e.exactDate ? ' and prices only on that date' : ''}.
              </li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap gap-2">
            {check.suggestedAsOf ? (
              <button
                type="button"
                onClick={() => onSetAsOf(check.suggestedAsOf!)}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:bg-accent-hover"
              >
                Set As-Of to {check.suggestedAsOf}
              </button>
            ) : null}
            <button
              type="button"
              onClick={onPriceAnyway}
              className="rounded-md border border-warn-line bg-surface-raised px-3 py-1.5 text-xs font-medium text-warn hover:bg-warn-tint"
            >
              Price anyway
            </button>
          </div>
        </div>
      )}
      {(check.anchoredAfter?.length ?? 0) > 0 && check.after.length === 0 && (
        <div role="status" data-testid="pricing-date-warning" className="rounded-lg border border-warn-line bg-warn-tint/60 px-3 py-2.5 text-xs">
          <p className="font-medium text-warn">
            {check.anchoredAfter!.length === 1 ? 'An input is' : 'Inputs are'} dated after the As-Of {asOf}: the price will not be the one of{' '}
            {check.anchoredAfter!.length === 1 ? 'its' : 'their'} own date.
          </p>
          <ul className="mt-1 space-y-0.5 text-warn">
            {check.anchoredAfter!.map((e) => (
              <li key={`${e.kind}:${e.name}`} data-testid="pricing-date-warning-item">
                {capitalise(e.kind)} “{e.name}” is dated {e.date}; it is rebuilt at {asOf}
                {e.inlineRates ? ` with the rates typed for ${e.date}` : ` from the market quotes of ${asOf}`}.
              </li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onSetAsOf(check.anchoredAfter!.map((e) => e.date).sort().reverse()[0])}
              className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:bg-accent-hover"
              data-testid="pricing-date-warning-set"
            >
              Set As-Of to {check.anchoredAfter!.map((e) => e.date).sort().reverse()[0]}
            </button>
          </div>
        </div>
      )}
      {check.stale.map((e) => (
        <p key={`${e.kind}:${e.name}`} className="text-xs text-fg-muted" data-testid="pricing-date-note">
          {capitalise(e.kind)} “{e.name}” is dated {e.date}; the helpers are built from that date.
        </p>
      ))}
    </div>
  );
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
