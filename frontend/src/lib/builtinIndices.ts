/**
 * Standard indices the API registers by itself when a request names them
 * without a definition (its built-in catalog). A curve whose helpers use one
 * of these prices without a saved index of that id; the portal must not
 * refuse it.
 */
export const BUILTIN_INDEX_IDS: ReadonlySet<string> = new Set([
  'ESTR',
  'SOFR',
  'SONIA',
  'EURIBOR_1M',
  'EURIBOR_3M',
  'EURIBOR_6M',
  'EURIBOR_12M',
  'USD_LIBOR_3M',
  'USD_LIBOR_6M',
  'GBP_LIBOR_3M',
  'GBP_LIBOR_6M',
]);

export function isBuiltinIndex(id: string): boolean {
  return BUILTIN_INDEX_IDS.has(id);
}

/** Referenced index ids that are neither saved/resolved nor built in. */
export function missingIndexIds(referenced: string[], resolved: Array<{ id: string }>): string[] {
  return Array.from(new Set(referenced)).filter(id => !resolved.some(d => d.id === id) && !isBuiltinIndex(id));
}
