// Older versions kept a quote book in browser storage. Nothing reads it any
// more (market data lives in the market-data service); "Delete everything"
// removes what an older version may have left behind.
const LEGACY_KEYS = ['quantra_quote_book', 'quantra_quotes', 'quantra_quote_resolution_mode', 'quantra_vol_sample_cache_v1'];

/** Remove browser-storage leftovers of older versions. */
export function clearBrowserQuoteBooks(): void {
  for (const key of LEGACY_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* storage unavailable */
    }
  }
}

/**
 * The browser quote book is gone; this returns nothing. Kept only because a
 * product-page test asserts it is never called (remove with that assertion).
 */
export function getQuoteBook(): never[] {
  return [];
}
