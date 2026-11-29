/**
 * "Show technical details": a per-browser preference (Settings → Display),
 * off by default. With it off the portfolio pages show only what a desk user
 * acts on: no execution figures (timings, engine requests, how trades were
 * prepared for the engine), no Diagnostics tab on run pages, no Diagnostics
 * section on the book editor, no maintenance runs in the runs list. With it on,
 * those come back in the places named "Diagnostics".
 *
 * Remembered in localStorage like the other UI preferences (never pricing
 * data).
 */
import { useCallback, useEffect, useState } from 'react';

export const TECHNICAL_DETAILS_KEY = 'quantra.ui.showTechnicalDetails';
const EVENT = 'quantra:technical-details';

export function readShowTechnicalDetails(): boolean {
  try {
    return window.localStorage.getItem(TECHNICAL_DETAILS_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeShowTechnicalDetails(on: boolean): void {
  try {
    window.localStorage.setItem(TECHNICAL_DETAILS_KEY, on ? 'true' : 'false');
  } catch {
    // storage unavailable: the choice lasts for this page only
  }
  try {
    window.dispatchEvent(new CustomEvent(EVENT, { detail: on }));
  } catch {
    // no window events (tests without a DOM)
  }
}

/** The preference, kept in step across components and tabs. */
export function useShowTechnicalDetails(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(readShowTechnicalDetails);
  useEffect(() => {
    const sync = () => setOn(readShowTechnicalDetails());
    const onStorage = (e: StorageEvent) => {
      if (e.key === TECHNICAL_DETAILS_KEY) sync();
    };
    window.addEventListener(EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  const set = useCallback((next: boolean) => {
    setOn(next);
    writeShowTechnicalDetails(next);
  }, []);
  return [on, set];
}
