/**
 * Names of the rows a product save creates.
 *
 * A product save never creates a row under a name the user typed: the priced
 * row is named after the trade record id, and a row owned by the trade (an
 * input that exists nowhere else) gets a generated, recognisable name.
 */

/** Cap the product-name part so derived names stay readable (and well under
 * any storage limit) even for very long product names. */
const MAX_PRODUCT_NAME_PART = 80;

/** Short collision-resistant suffix: base36 millis + 4 random base36 chars. */
function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Name of a trade's priced row: derived from the trade record id (unique by
 * construction), never from the display name, so two trades may share a
 * display name.
 */
export function pricedRowName(recordId: string): string {
  return `${recordId} · priced`;
}

/** Marker every trade-owned row name ends with. */
const TRADE_OWNED_MARK = 'owned by a trade';

/**
 * Name of a row a trade owns (an input that exists nowhere else, such as an
 * inline credit curve). The generated name can never equal a name the user
 * typed, and `isTradeOwnedName` recognises it so lists and pickers can hide
 * these rows.
 */
export function tradeOwnedName(tradeName: string, role: string): string {
  const trimmed = (tradeName ?? '').trim() || 'trade';
  const clipped = trimmed.length > MAX_PRODUCT_NAME_PART ? trimmed.slice(0, MAX_PRODUCT_NAME_PART).trimEnd() : trimmed;
  return `${clipped} · ${role} (${TRADE_OWNED_MARK} ${uniqueSuffix()})`;
}

/** True for a row created by a trade save (see `tradeOwnedName`). */
export function isTradeOwnedName(name: string | null | undefined): boolean {
  return typeof name === 'string' && new RegExp(`\\(${TRADE_OWNED_MARK} [0-9a-z]+\\)$`).test(name);
}
