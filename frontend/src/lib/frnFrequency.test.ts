import { describe, expect, it } from 'vitest';
import { frnFrequencyFor, frnIndexFrequency } from './frnFrequency';

describe('FRN coupon frequency follows the index tenor', () => {
  it('maps the standard tenors', () => {
    expect(frnIndexFrequency({ tenor_number: 1, tenor_time_unit: 'Months' })).toBe('Monthly');
    expect(frnIndexFrequency({ tenor_number: 3, tenor_time_unit: 'Months' })).toBe('Quarterly');
    expect(frnIndexFrequency({ tenor: { n: 6, unit: 'Months' } })).toBe('Semiannual');
    expect(frnIndexFrequency({ tenor_number: 12, tenor_time_unit: 'Months' })).toBe('Annual');
    expect(frnIndexFrequency({ tenor_number: 1, tenor_time_unit: 'Years' })).toBe('Annual');
  });

  it('a non-standard tenor has no frequency: the user must pick (no silent fallback)', () => {
    expect(frnIndexFrequency({ tenor_number: 5, tenor_time_unit: 'Months' })).toBeNull();
    expect(frnFrequencyFor('index', null, 'Semiannual')).toBe('');
  });

  it('follows the index in index mode, keeps the user value when overridden', () => {
    expect(frnFrequencyFor('index', 'Quarterly', 'Semiannual')).toBe('Quarterly');
    expect(frnFrequencyFor('overridden', 'Quarterly', 'Annual')).toBe('Annual');
  });
});
