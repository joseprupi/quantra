import { describe, expect, it } from 'vitest';
import { isMissingSpotError, missingSpotMessage, spotFromLabel } from './spotSource';

describe('spotFromLabel', () => {
  it('maps the backend values', () => {
    expect(spotFromLabel('given')).toBe('given');
    expect(spotFromLabel('file_bid_ask_mid')).toBe('file bid-ask mid');
    expect(spotFromLabel('index_close:NDX.CLOSE@2024-03-15')).toBe('index close NDX.CLOSE 2024-03-15');
  });
  it('handles legacy and missing values', () => {
    expect(spotFromLabel(undefined)).toBe('given');
    expect(spotFromLabel(null)).toBe('given');
    expect(spotFromLabel('request')).toBe('given');
    expect(spotFromLabel('underlying_bid_eod/underlying_ask_eod mid')).toBe('underlying_bid_eod/underlying_ask_eod mid');
  });
});

describe('missing spot', () => {
  it('detects the code plus a spot message', () => {
    expect(isMissingSpotError({ code: 'option_quotes_invalid', error: 'no usable underlying price column for the spot; give spot' })).toBe(true);
    expect(isMissingSpotError({ code: 'option_quotes_invalid', error: 'No index close stored for NDX.CLOSE on 2024-03-15; give spot' })).toBe(true);
  });
  it('ignores other errors', () => {
    expect(isMissingSpotError({ code: 'option_quotes_invalid', error: 'unknown root XYZ' })).toBe(false);
    expect(isMissingSpotError({ code: 'option_quotes_unavailable', error: 'no underlying price' })).toBe(false);
    expect(isMissingSpotError(null)).toBe(false);
  });
  it('names the underlying and date', () => {
    expect(missingSpotMessage('NDX', '2024-03-15')).toBe(
      'The licensed file has no underlying price for NDX. Enter the index close for 2024-03-15 in Spot override, or load index closes into market data.',
    );
  });
});
