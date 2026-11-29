import { useEffect, useRef } from 'react';

/**
 * Calls `fn` once `delayMs` after the last change of `trigger`, while
 * `enabled`. A new change (or disabling) cancels the pending call; the first
 * value of `trigger` never fires (only changes do).
 */
export function useDebouncedRun(trigger: number, delayMs: number, enabled: boolean, fn: () => void): void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const first = useRef(trigger);
  useEffect(() => {
    if (!enabled || trigger === first.current) return undefined;
    const t = setTimeout(() => fnRef.current(), delayMs);
    return () => clearTimeout(t);
  }, [trigger, delayMs, enabled]);
}
