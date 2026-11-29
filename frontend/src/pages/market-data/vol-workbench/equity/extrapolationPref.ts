/**
 * The "hide extrapolation" choice of the equity vol charts, remembered in
 * localStorage (a UI preference only, never pricing data). Default: shown
 * (the full returned grid, extrapolated part shaded).
 */
import { useCallback, useState } from 'react';

export const HIDE_EXTRAPOLATION_KEY = 'quantra.ui.volWorkbench.hideExtrapolation';

export function readHideExtrapolation(): boolean {
  try {
    return window.localStorage.getItem(HIDE_EXTRAPOLATION_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeHideExtrapolation(hidden: boolean): void {
  try {
    window.localStorage.setItem(HIDE_EXTRAPOLATION_KEY, hidden ? 'true' : 'false');
  } catch {
    // storage unavailable: the choice lasts for this page only
  }
}

export function useHideExtrapolation(): [boolean, (hidden: boolean) => void] {
  const [hidden, setHidden] = useState(readHideExtrapolation);
  const set = useCallback((h: boolean) => {
    setHidden(h);
    writeHideExtrapolation(h);
  }, []);
  return [hidden, set];
}

/**
 * Vol axis upper bound when the extrapolation is shown: max(fitted max × 1.1,
 * extrapolated max), capped at 3 × the fitted max (wild wings would flatten
 * the fitted part); `capped` says so.
 */
export function volAxisMax(fittedMax: number, extrapolatedMax: number | null): { max: number; capped: boolean } {
  const base = fittedMax * 1.1;
  if (extrapolatedMax === null || !Number.isFinite(extrapolatedMax)) return { max: base, capped: false };
  if (extrapolatedMax > fittedMax * 3 * (1 + 1e-9)) return { max: fittedMax * 3, capped: true };
  return { max: Math.max(base, extrapolatedMax), capped: false };
}
