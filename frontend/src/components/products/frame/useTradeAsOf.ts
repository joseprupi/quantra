// The As-Of a trade page prices on.
//
// "Follow workspace date" (on by default): the page's As-Of is the header's
// date, the field is locked and mirrors it; setting an As-Of (the pre-flight's
// "Set As-Of to …") moves the workspace date, as it always did. Off: the page
// keeps its own date (starting from the workspace date), which the header
// does not change. A market snapshot fixes the As-Of to its date either way.
import { useCallback, useState } from 'react';
import { useAsOfDate } from '../../../hooks/useAsOfDate';
import { usePricingSnapshot, type PricingSnapshot } from '../MarketSnapshotSelect';

export interface TradeAsOf {
  /** The As-Of the page prices on (the snapshot's date when one is chosen). */
  asOf: string;
  /** The date before any snapshot: the workspace date or the trade's own. */
  baseAsOf: string;
  workspaceAsOf: string;
  follow: boolean;
  setFollow: (follow: boolean) => void;
  /** Set the page's As-Of (leaves a chosen snapshot). */
  setAsOf: (date: string) => void;
  snap: PricingSnapshot;
}

/**
 * `ownDate`: start with the trade's own date instead of following the
 * workspace (a deep link that pins the As-Of, e.g. from the vol workbench).
 */
export function useTradeAsOf(ownDate?: string | null): TradeAsOf {
  const { asOfDate: workspaceAsOf, setAsOfDate } = useAsOfDate();
  const [follow, setFollowState] = useState(!ownDate);
  const [own, setOwn] = useState(ownDate || workspaceAsOf);
  const baseAsOf = follow ? workspaceAsOf : own;
  const snap = usePricingSnapshot(baseAsOf);

  const setFollow = useCallback(
    (next: boolean) => {
      // Turning it off starts from the date on screen.
      if (!next) setOwn(workspaceAsOf);
      setFollowState(next);
    },
    [workspaceAsOf],
  );
  const setBase = useCallback((date: string) => (follow ? setAsOfDate(date) : setOwn(date)), [follow, setAsOfDate]);
  const setAsOf = snap.setAsOf(setBase);

  return { asOf: snap.asOf, baseAsOf, workspaceAsOf, follow, setFollow, setAsOf, snap };
}
