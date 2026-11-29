import { describe, expect, it } from 'vitest';
import { toInlineIndexRef } from './inlineIndexRef';
import { indexDefWithSourceForApi, normalizeIndexDefForApi } from '../api-normalizers';
import type { IndexDef } from '../types';

const EURIBOR: IndexDef = {
  id: 'EURIBOR_6M_BOOKS',
  name: 'Euribor',
  index_type: 'Ibor',
  currency: 'EUR',
  tenor: { n: 6, unit: 'Months' },
  fixing_days: 2,
  calendar: 'TARGET',
  day_counter: 'Actual360',
  business_day_convention: 'ModifiedFollowing',
  end_of_month: false,
  fixings: [{ date: '2026-11-18', value: 0.0214 }],
  fixings_source: { kind: 'series', quote_id: 'EUR.RATES.SYN.EURIBOR6M.1D.RATE' },
};

describe('toInlineIndexRef', () => {
  it('sends the saved index\'s fixings source (the form prices what the saved trade prices)', () => {
    const ref = toInlineIndexRef(EURIBOR);
    expect(ref.body.fixings_source).toEqual({ kind: 'series', quote_id: 'EUR.RATES.SYN.EURIBOR6M.1D.RATE' });
    expect(ref.body.fixings).toEqual(EURIBOR.fixings);
    expect(ref).toMatchObject({ name: 'EURIBOR_6M_BOOKS', kind: 'IborIndex', currency: 'EUR' });
  });

  it('sends no source for an index without one', () => {
    const { fixings_source: _drop, ...plain } = EURIBOR;
    expect('fixings_source' in toInlineIndexRef(plain).body).toBe(false);
  });
});

describe('normalizeIndexDefForApi and the fixings source', () => {
  it('keeps it only for the routes that resolve it', () => {
    expect(normalizeIndexDefForApi(EURIBOR).fixings_source).toBeUndefined();
    expect([EURIBOR].map(normalizeIndexDefForApi)[0].fixings_source).toBeUndefined();
    expect(indexDefWithSourceForApi(EURIBOR).fixings_source).toEqual(EURIBOR.fixings_source);
    expect(indexDefWithSourceForApi(EURIBOR).tenor).toEqual({ n: 6, unit: 'Months' });
  });
});
