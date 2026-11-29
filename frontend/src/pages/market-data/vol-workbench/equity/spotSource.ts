/**
 * The spot of a loaded option-quote sheet: where it came from (summary label)
 * and the actionable message when a licensed file carries no underlying price.
 */
import type { ApiErrorEnvelope } from '../../../../lib/api/types';

/**
 * True when loading a sheet failed because no spot could be found: the file
 * has no underlying price and none was given (nor resolved from index closes).
 * Matches the code plus a message check so other `option_quotes_invalid`
 * failures keep their generic rendering.
 */
export function isMissingSpotError(envelope: ApiErrorEnvelope | null | undefined): boolean {
  if (!envelope || envelope.code !== 'option_quotes_invalid') return false;
  const text = `${envelope.error ?? ''} ${JSON.stringify(envelope.details ?? [])}`.toLowerCase();
  return /underlying price|spot|index close/.test(text);
}

export function missingSpotMessage(underlying: string, quoteDate: string): string {
  const u = underlying || 'this underlying';
  const d = quoteDate || 'the quote date';
  return (
    `The licensed file has no underlying price for ${u}. ` +
    `Enter the index close for ${d} in Spot override, or load index closes into market data.`
  );
}

/**
 * Human label for `source.spot_from`. New backend values: `given`,
 * `file_bid_ask_mid`, `index_close:<series>@<date>`; older free-text values
 * (`request`, `pasted spot`, a column label, `market data <id>`) pass through,
 * `request` read as given.
 */
export function spotFromLabel(spotFrom: string | null | undefined): string {
  const raw = (spotFrom ?? '').trim();
  if (raw === '' || raw === 'given' || raw === 'request') return 'given';
  if (raw === 'file_bid_ask_mid') return 'file bid-ask mid';
  if (raw.startsWith('index_close:')) {
    const rest = raw.slice('index_close:'.length);
    const at = rest.lastIndexOf('@');
    if (at < 0) return `index close ${rest}`.trim();
    return `index close ${rest.slice(0, at)} ${rest.slice(at + 1)}`.trim();
  }
  return raw;
}
