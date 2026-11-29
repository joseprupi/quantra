import { useCallback, useMemo, useRef, useState, type SyntheticEvent } from 'react';

/**
 * Tracks whether the user edited a product form since it was loaded or saved.
 *
 * Product pages price a saved trade by reference (`{<trade>_id, as_of}`): the
 * orchestrator loads the STORED version. Once the user edits the form, the
 * stored version no longer matches the screen, so the page must price the
 * form (inline arm) instead. The saved-trade link (`appGraph`) itself is kept
 * because the save path needs it to PATCH the same rows.
 *
 * Detection is event based: spread `editCaptureProps` on the element wrapping
 * the trade inputs. Any `change` / `input` event from inside it marks the form
 * edited (visible from the render that the field's own state change causes).
 * Programmatic hydration (setState on load) fires no DOM events, so a freshly
 * loaded trade stays clean. Elements inside `[data-trade-edit-ignore]` (the
 * name / reason inputs of the save bar, the As-Of date) do not count.
 * Button-driven edits (add / remove a row) call `markEdited` next to their
 * own state update.
 *
 * A false positive only makes the page price what is on screen, which is the
 * correct number; a false negative would price a stale version.
 */
export function useTradeEditTracker() {
  // The flag lives in a ref and is NEVER set through React state from the
  // edit event itself. A state update queued by the capture handler (even
  // deferred to a microtask) made the browser drop the FIRST edit after a
  // load or save: fields update with functional updaters reading
  // `e.target.value`, and the extra update made React apply them after the
  // controlled input had been restored to its old value. Every edit already
  // re-renders the page through the field's own state, and that render reads
  // the ref; markClean forces a render itself.
  const editedRef = useRef(false);
  const [, setCleanTick] = useState(0);

  const markEdited = useCallback(() => {
    editedRef.current = true;
  }, []);
  const markClean = useCallback(() => {
    editedRef.current = false;
    setCleanTick((n) => n + 1);
  }, []);

  const onEdit = useCallback((event: SyntheticEvent) => {
    const target = event.target as Element | null;
    if (target && typeof target.closest === 'function' && target.closest('[data-trade-edit-ignore]')) {
      return;
    }
    editedRef.current = true;
  }, []);

  const editCaptureProps = useMemo(
    () => ({ onChangeCapture: onEdit, onInputCapture: onEdit }),
    [onEdit],
  );

  return { edited: editedRef.current, markEdited, markClean, editCaptureProps };
}

/**
 * True when Price should use the by-reference arm: the trade is saved
 * server-side AND the form was not edited since it was loaded or saved.
 */
export function shouldPriceByReference(savedTradeId: string | null | undefined, edited: boolean): boolean {
  return Boolean(savedTradeId) && !edited;
}

/**
 * Remembers which saved trade the form currently holds, so a page's load
 * effect hydrates the form only when the route points at a DIFFERENT trade.
 * Without it, the navigation right after a save (and, on some pages, any
 * As-Of change) re-ran the load and overwrote edits the user had just typed.
 */
export function useLoadedTradeGuard() {
  const heldId = useRef<string | null>(null);
  /** True (and records `id`) when the form does not hold `id` yet. */
  const shouldHydrate = useCallback((id: string) => {
    if (heldId.current === id) return false;
    heldId.current = id;
    return true;
  }, []);
  /** The form now holds `id` (call after a save, before navigating to it). */
  const markHeld = useCallback((id: string) => {
    heldId.current = id;
  }, []);
  /** Forget `id` (e.g. a load was cancelled before it applied). */
  const release = useCallback((id: string) => {
    if (heldId.current === id) heldId.current = null;
  }, []);
  return { shouldHydrate, markHeld, release };
}

