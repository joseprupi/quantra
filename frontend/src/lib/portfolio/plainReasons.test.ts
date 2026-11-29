import { afterEach, describe, expect, it } from 'vitest';
import { plainReason, plainRunFailure } from './plainReasons';
import { readShowTechnicalDetails, TECHNICAL_DETAILS_KEY, writeShowTechnicalDetails } from './technicalDetails';

describe('plainReason', () => {
  it('names the index and the date of a missing fixing when the details have them', () => {
    const r = plainReason('missing_required_fixing', [{ index: 'EURIBOR_6M', fixing_date: '2026-11-19' }]);
    expect(r).toEqual({ text: 'No fixing for EURIBOR 6M on 2026-11-19: add the fixing to the index, or value on a later snapshot that holds it.', specific: true });
  });

  it('falls back to a generic sentence without details, never the code', () => {
    const r = plainReason('missing_required_fixing');
    expect(r.specific).toBe(false);
    expect(r.text).not.toContain('missing_required_fixing');
    expect(r.text).toMatch(/fixing/);
  });

  it('maps product-specific codes to their kind', () => {
    expect(plainReason('swap_ir_quote_resolution_failed').text).toMatch(/market quote/);
    expect(plainReason('bond_discount_curve_not_found').text).toMatch(/curve/);
    expect(plainReason('cds_missing_trade_fields', null, 'maturity_date').text).toBe('The trade is incomplete (maturity date): fill it in on the trade page.');
    expect(plainReason('sensitivity_quote_not_a_rate').text).toMatch(/not a rate/);
  });

  it('names the dated object and both dates of an as-of mismatch', () => {
    const r = plainReason('pricing_as_of_mismatch', [{ name: 'SYN_GAS curve', reference_date: '2026-11-13', as_of: '2026-11-19' }]);
    expect(r.text).toBe('SYN_GAS curve is dated 2026-11-13 but the valuation date is 2026-11-19: value on a snapshot of 2026-11-13, or update it to the valuation date.');
    // The shape the commodity refusal carries (entity + human kind).
    const c = plainReason('pricing_as_of_mismatch', [{ kind: 'Commodity curve', entity: 'SYN_CL futures', reference_date: '2026-11-13', as_of: '2026-11-19', rule: 'pricing_as_of_mismatch' }]);
    expect(c.text).toBe('Commodity curve SYN_CL futures is dated 2026-11-13 but the valuation date is 2026-11-19: value on a snapshot of 2026-11-13, or update it to the valuation date.');
  });

  it('names the snapshot item that is missing', () => {
    expect(plainReason('snapshot_missing_item', [{ kind: 'vol_surface', name: 'EUR cube' }]).text).toBe(
      'The snapshot does not hold the volatility surface EUR cube this trade uses: build a new snapshot, or value anyway without this trade.',
    );
  });

  it('has a plain sentence for unknown codes and failed runs', () => {
    expect(plainReason('something_new').text).not.toContain('something_new');
    expect(plainRunFailure('run_failed')).toMatch(/Start it again/);
  });
});

describe('Show technical details', () => {
  afterEach(() => window.localStorage.removeItem(TECHNICAL_DETAILS_KEY));
  it('is off by default and remembered per browser', () => {
    expect(readShowTechnicalDetails()).toBe(false);
    writeShowTechnicalDetails(true);
    expect(window.localStorage.getItem(TECHNICAL_DETAILS_KEY)).toBe('true');
    expect(readShowTechnicalDetails()).toBe(true);
    writeShowTechnicalDetails(false);
    expect(readShowTechnicalDetails()).toBe(false);
  });
});
