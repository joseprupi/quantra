import { describe, expect, it } from 'vitest';
import forwardsResult from './fixtures/synthetic_ndx_like_forwards_result.json';
import calibrateResult from './fixtures/synthetic_ndx_like_svi_calibrate_result.json';
import sheetExcerpt from './fixtures/synthetic_ndx_like_sheet_excerpt.json';
import {
  ARBITRAGE_GRID_FLAG,
  DEFAULT_BANDS,
  bandEdgesValid,
  buildCalibrateRequest,
  buildForwardsRequest,
  buildMarketBody,
  buildParseRequest,
  buildValidateRequest,
  cleanFilter,
  equityOptionPriceLink,
  isEngineEquitySurfaceRow,
  sheetQueryString,
  type MarketSelection,
} from './equityVolApi';
import type { ForwardExpiry, SheetResponse, TermStructureSpec } from './types';

const tableMarket: MarketSelection = {
  sheet: { kind: 'table', underlying: '^SYN', quoteDate: '2026-09-30', snapshot: 'eod', root: 'SYN' },
  currency: 'USD',
  discountingCurveId: '11111111-1111-1111-1111-111111111111',
};

const parsed: SheetResponse = {
  as_of_date: '2026-09-30',
  spot: { id: 'NDX_SYN_SPOT', kind: 'Price', value: 24000, quote_type: 'Curve' },
  sheet: sheetExcerpt as SheetResponse['sheet'],
  source: { file: 'pasted json', source: 'pasted', licensed: false },
  licensed: false,
};
const pastedMarket: MarketSelection = {
  sheet: { kind: 'pasted', parsed },
  currency: 'USD',
  discountingCurveId: '22222222-2222-2222-2222-222222222222',
};

describe('buildMarketBody', () => {
  it('references the table sheet and leaves the spot to the server', () => {
    expect(buildMarketBody(tableMarket)).toEqual({
      sheet_ref: { underlying: '^SYN', quote_date: '2026-09-30', snapshot: 'eod', root: 'SYN' },
      currency: 'USD',
      discounting_curve: { id: '11111111-1111-1111-1111-111111111111' },
    });
  });

  it('sends a pasted sheet inline with its as-of date and spot', () => {
    const body = buildMarketBody(pastedMarket);
    expect(body.sheet).toBe(parsed.sheet);
    expect(body.as_of_date).toBe('2026-09-30');
    expect(body.spot).toBe(24000);
    expect(body).not.toHaveProperty('sheet_ref');
  });

  it('keeps an explicit spot override, min days, indices and the set filter fields only', () => {
    const body = buildMarketBody({
      ...tableMarket,
      sheet: { ...tableMarket.sheet, minDaysToExpiry: 7 } as MarketSelection['sheet'],
      spot: 6700.5,
      indices: [{ id: 'SOFR', index_type: 'Overnight' }],
      filter: { max_relative_spread: 0.05, min_quotes_per_expiry: Number.NaN },
    });
    expect((body.sheet_ref as Record<string, unknown>).min_days_to_expiry).toBe(7);
    expect(body.spot).toBe(6700.5);
    expect(body.indices).toEqual([{ id: 'SOFR', index_type: 'Overnight' }]);
    expect(body.filter).toEqual({ max_relative_spread: 0.05 });
  });

  it('refuses without a discounting curve', () => {
    expect(() => buildMarketBody({ ...tableMarket, discountingCurveId: '' })).toThrow(/discounting curve/);
  });
});

describe('cleanFilter', () => {
  it('is undefined when nothing is set', () => {
    expect(cleanFilter({})).toBeUndefined();
    expect(cleanFilter(undefined)).toBeUndefined();
  });
});

describe('forwards / calibrate requests', () => {
  it('forwards: names the returned dividend curve when asked', () => {
    expect(buildForwardsRequest(pastedMarket, { dividendCurveId: 'NDX_SYN_DIV' }).dividend_curve_id).toBe('NDX_SYN_DIV');
    expect(buildForwardsRequest(pastedMarket)).not.toHaveProperty('dividend_curve_id');
  });

  it('calibrate: pastes the forwards result expiries as is and keeps method options per method', () => {
    const forwards = forwardsResult.expiries as ForwardExpiry[];
    const svi = buildCalibrateRequest(pastedMarket, {
      method: 'SviPerExpiry',
      forwards,
      svi: { enforce_butterfly: true, min_forward_vol: undefined },
      ssvi: { weighting: 'Vega' },
    });
    expect(svi.method).toBe('SviPerExpiry');
    expect(svi.forwards).toBe(forwards);
    expect(svi.svi).toEqual({ enforce_butterfly: true });
    expect(svi).not.toHaveProperty('ssvi');
    const ssvi = buildCalibrateRequest(pastedMarket, {
      method: 'Ssvi',
      ssvi: { weighting: 'BidAsk', max_abs_log_moneyness: 0.8 },
      strikesAsMoneyness: [0.8, 1, 1.2],
      volSurfaceId: 'NDX_SYN_VOL',
    });
    expect(ssvi.ssvi).toEqual({ weighting: 'BidAsk', max_abs_log_moneyness: 0.8 });
    expect(ssvi.output_grid).toEqual({ strikes_as_moneyness: [0.8, 1, 1.2] });
    expect(ssvi.vol_surface_id).toBe('NDX_SYN_VOL');
    expect(ssvi).not.toHaveProperty('forwards');
  });
});

describe('buildValidateRequest', () => {
  const spec = forwardsResult.dividend_curve_spec as TermStructureSpec;

  it('validates a saved surface on the implied dividend curve with fit + arbitrage', () => {
    const body = buildValidateRequest(pastedMarket, {
      surface: { kind: 'saved', id: '33333333-3333-3333-3333-333333333333', name: 'x' },
      dividend: { kind: 'spec', spec },
      forwards: forwardsResult.expiries as ForwardExpiry[],
      checks: { fit: true, arbitrage: true, simulation: false },
      bands: DEFAULT_BANDS,
    });
    expect(body.surface).toEqual({ id: '33333333-3333-3333-3333-333333333333' });
    expect(body.dividend_curve_spec).toBe(spec);
    expect(body.checks).toEqual({ fit: true, arbitrage: true, simulation: false });
    expect(body).not.toHaveProperty('simulation');
    expect(body.bands).toEqual(DEFAULT_BANDS);
  });

  it('sends an unsaved calibrate payload inline without the platform provenance', () => {
    const spec = calibrateResult.vol_surface_spec_svi;
    const body = buildValidateRequest(pastedMarket, {
      surface: {
        kind: 'inline',
        name: 'NDX_SYN SviPerExpiry svi (unsaved)',
        volKind: 'SviVolSpec',
        payload: { ...spec.payload, provenance: { kind: 'calibrated_vol_surface' } },
      },
      dividend: { kind: 'saved', curveId: '44444444-4444-4444-4444-444444444444' },
      checks: { fit: false, arbitrage: false, simulation: true },
      simulation: { paths: 2048, seed: 42, steps_per_year: 252 },
    });
    const surface = body.surface as { kind: string; payload: Record<string, unknown> };
    expect(surface.kind).toBe('SviVolSpec');
    expect(surface.payload).not.toHaveProperty('provenance');
    expect(surface.payload.slices).toEqual(spec.payload.slices);
    expect(body.dividend_curve).toEqual({ id: '44444444-4444-4444-4444-444444444444' });
    expect(body.simulation).toEqual({ paths: 2048, seed: 42, steps_per_year: 252 });
  });

  it('refuses no checks, a simulation without paths and bad band edges', () => {
    const base = {
      surface: { kind: 'saved' as const, id: 'x', name: 'x' },
      dividend: { kind: 'none' as const },
    };
    expect(() => buildValidateRequest(pastedMarket, { ...base, checks: { fit: false, arbitrage: false, simulation: false } })).toThrow(/at least one/);
    expect(() => buildValidateRequest(pastedMarket, { ...base, checks: { fit: false, arbitrage: false, simulation: true } })).toThrow(/paths/);
    expect(() =>
      buildValidateRequest(pastedMarket, {
        ...base,
        checks: { fit: true, arbitrage: false, simulation: false },
        bands: { moneyness: [0.9, 0.9], maturities: [1] },
      }),
    ).toThrow(/Moneyness/);
  });

  it('local vol grid flag: sent inside checks under the engine name only when on, refused without arbitrage', () => {
    const base = {
      surface: { kind: 'saved' as const, id: 'x', name: 'x' },
      dividend: { kind: 'none' as const },
    };
    expect(ARBITRAGE_GRID_FLAG).toBe('arbitrage_grid');
    const on = buildValidateRequest(pastedMarket, { ...base, checks: { fit: true, arbitrage: true, simulation: false, arbitrageGrid: true } });
    expect(on.checks).toEqual({ fit: true, arbitrage: true, simulation: false, arbitrage_grid: true });
    const off = buildValidateRequest(pastedMarket, { ...base, checks: { fit: true, arbitrage: true, simulation: false, arbitrageGrid: false } });
    expect(off.checks).toEqual({ fit: true, arbitrage: true, simulation: false });
    expect(() => buildValidateRequest(pastedMarket, { ...base, checks: { fit: true, arbitrage: false, simulation: false, arbitrageGrid: true } })).toThrow(/arbitrage/);
  });

  it('band edges: > 0 and strictly increasing', () => {
    expect(bandEdgesValid([0.8, 1.2])).toBe(true);
    expect(bandEdgesValid([0, 1])).toBe(false);
    expect(bandEdgesValid([1, 0.5])).toBe(false);
    expect(bandEdgesValid([])).toBe(false);
  });
});

describe('sheet query / parse', () => {
  it('builds the table query string', () => {
    expect(sheetQueryString({ underlying: '^SPX', quoteDate: '2026-10-22', snapshot: '1545', root: 'SPX', minDaysToExpiry: 5 }))
      .toBe('underlying=%5ESPX&quote_date=2026-10-22&snapshot=1545&root=SPX&min_days_to_expiry=5');
  });

  it('sends JSON as `sheet` and anything else as `csv`', () => {
    const json = buildParseRequest({ text: JSON.stringify(sheetExcerpt), quoteDate: '2026-09-30', spot: 24000 });
    expect(json.sheet).toEqual(sheetExcerpt);
    expect(json.quote_date).toBe('2026-09-30');
    expect(json.spot).toBe(24000);
    const csv = buildParseRequest({ text: 'expiration,strike,option_type\n2026-10-16,100,C', snapshot: 'eod' });
    expect(csv.csv).toContain('expiration');
    expect(csv).not.toHaveProperty('sheet');
    expect(() => buildParseRequest({ text: '  ' })).toThrow(/Paste/);
    expect(() => buildParseRequest({ text: '{not json' })).toThrow(/does not parse/);
  });
});

describe('saved equity surfaces and the price link', () => {
  it('recognises rows stored in the engine shape, not the editor shape', () => {
    expect(isEngineEquitySurfaceRow({ kind: 'SviVolSpec', payload: {} })).toBe(true);
    expect(isEngineEquitySurfaceRow({ kind: 'SsviVolSpec', payload: {} })).toBe(true);
    expect(isEngineEquitySurfaceRow({ kind: 'BlackVolSpec', payload: { base: { shape: 'SmileCube3D' } } })).toBe(true);
    expect(isEngineEquitySurfaceRow({ kind: 'BlackVolSpec', payload: { local_id: 'eq', base: { shape: 'Constant' } } })).toBe(false);
    expect(isEngineEquitySurfaceRow({ kind: 'BlackVolSpec', payload: { base: { shape: 'Constant' } } })).toBe(false);
    expect(isEngineEquitySurfaceRow({ kind: 'SwaptionVolSpec', payload: {} })).toBe(false);
  });

  it('links the equity option page to the saved surface and its market', () => {
    expect(equityOptionPriceLink({ volSurfaceId: 'v', asOf: '2026-09-30', spot: 24000, underlyingId: 'NDX_SYN', discountCurveId: 'd', dividendCurveId: 'q' }))
      .toBe('/products/equity-options/new?vol_surface=v&as_of=2026-09-30&spot=24000&underlying=NDX_SYN&discount_curve=d&dividend_curve=q');
  });
});
