import { describe, expect, it } from 'vitest';
import type { IndexDef } from './types';
import {
  fromSwapIndexInput,
  marketSwapIndexConventions,
  swapIndexConventionProblems,
  toSwapIndexInput,
} from './swapIndexConventions';

const ibor = (over: Partial<IndexDef>): IndexDef =>
  ({
    id: 'EURIBOR_6M',
    name: 'Euribor',
    index_type: 'Ibor',
    currency: 'EUR',
    tenor: { n: 6, unit: 'Months' },
    fixing_days: 2,
    calendar: 'TARGET',
    day_counter: 'Actual360',
    business_day_convention: 'ModifiedFollowing',
    ...over,
  }) as IndexDef;

describe('marketSwapIndexConventions', () => {
  it('EUR IBOR: annual 30/360 fixed leg on the index calendar', () => {
    const { conventions: c, source } = marketSwapIndexConventions(ibor({}));
    expect(c.kind).toBe('IborSwapIndex');
    expect(c.fixed_frequency).toBe('Annual');
    expect(c.fixed_day_counter).toBe('Thirty360');
    expect(c.fixed_calendar).toBe('TARGET');
    expect(c.float_tenor).toEqual({ n: 6, unit: 'Months' });
    expect(source).toMatch(/EuriborSwapIsdaFixA/);
  });

  it('USD IBOR: semiannual 30/360, US calendar, not the EUR defaults', () => {
    const { conventions: c } = marketSwapIndexConventions(
      ibor({ id: 'USD_LIBOR_3M', currency: 'USD', calendar: 'UnitedStates', tenor: { n: 3, unit: 'Months' } }),
    );
    expect(c.fixed_frequency).toBe('Semiannual');
    expect(c.fixed_day_counter).toBe('Thirty360');
    expect(c.calendar).toBe('UnitedStates');
    expect(c.fixed_calendar).toBe('UnitedStates');
    expect(c.float_calendar).toBe('UnitedStates');
    expect(c.float_tenor).toEqual({ n: 3, unit: 'Months' });
  });

  it('GBP IBOR: semiannual Act/365F', () => {
    const { conventions: c } = marketSwapIndexConventions(ibor({ currency: 'GBP', calendar: 'UnitedKingdom' }));
    expect(c.fixed_frequency).toBe('Semiannual');
    expect(c.fixed_day_counter).toBe('Actual365Fixed');
  });

  it('overnight: OIS swap index, annual, overnight day counter, 1D float tenor', () => {
    const { conventions: c } = marketSwapIndexConventions(
      ibor({ id: 'SOFR', index_type: 'Overnight', currency: 'USD', calendar: 'UnitedStates', day_counter: 'Actual360', fixing_days: 0 }),
    );
    expect(c.kind).toBe('OisSwapIndex');
    expect(c.fixed_frequency).toBe('Annual');
    expect(c.fixed_day_counter).toBe('Actual360');
    expect(c.float_tenor).toEqual({ n: 1, unit: 'Days' });
    expect(c.spot_days).toBe(0);
  });

  it('unknown currency: says so in the source', () => {
    const { source } = marketSwapIndexConventions(ibor({ currency: 'SEK' }));
    expect(source).toMatch(/No swap-market convention on file for SEK/);
  });
});

describe('toSwapIndexInput / fromSwapIndexInput', () => {
  it('round-trips the conventions through the wire shape', () => {
    const { conventions } = marketSwapIndexConventions(ibor({ currency: 'USD', calendar: 'UnitedStates' }));
    const wire = toSwapIndexInput('USD_SWAP_6M', 'USD_LIBOR_6M', conventions);
    expect(wire.id).toBe('USD_SWAP_6M');
    expect(wire.float_index_id).toBe('USD_LIBOR_6M');
    expect(wire.fixed_leg?.fixed_frequency).toBe('Semiannual');
    expect(Object.keys(wire.fixed_leg || {}).every((k) => k.startsWith('fixed_'))).toBe(true);
    expect(Object.keys(wire.float_leg || {}).every((k) => k.startsWith('float_'))).toBe(true);
    expect(fromSwapIndexInput(wire, marketSwapIndexConventions(undefined).conventions)).toEqual(conventions);
  });
});

describe('swapIndexConventionProblems', () => {
  const idx = ibor({});
  const ok = marketSwapIndexConventions(idx).conventions;

  it('accepts the market defaults for Hull-White and SABR', () => {
    expect(swapIndexConventionProblems(ok, idx, 'hullWhite')).toEqual([]);
    expect(swapIndexConventionProblems(ok, idx, 'sabrCalibrate')).toEqual([]);
  });

  it('blocks Hull-White on an OIS swap index, non-Forward rule, EOM and a calendar off the fixing calendar', () => {
    const ois = marketSwapIndexConventions(ibor({ id: 'ESTR', index_type: 'Overnight' })).conventions;
    expect(swapIndexConventionProblems(ois, ibor({ id: 'ESTR', index_type: 'Overnight' }), 'hullWhite')[0]).toMatch(/IBOR swap index/);
    const bad = { ...ok, fixed_date_rule: 'Backward', fixed_eom: true, fixed_calendar: 'UnitedStates' };
    const problems = swapIndexConventionProblems(bad, idx, 'hullWhite');
    expect(problems.join(' ')).toMatch(/date rule Forward/);
    expect(problems.join(' ')).toMatch(/end-of-month off/);
    expect(problems.join(' ')).toMatch(/fixing calendar TARGET \(got UnitedStates\)/);
  });

  it('blocks SABR calibration on an OIS swap index', () => {
    const ois = { ...ok, kind: 'OisSwapIndex' as const };
    expect(swapIndexConventionProblems(ois, idx, 'sabrCalibrate')[0]).toMatch(/does not accept an OIS swap index/);
    expect(swapIndexConventionProblems(ois, idx, 'sample')).toEqual([]);
  });
});
