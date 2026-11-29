import { describe, expect, it } from 'vitest';
import type { VolSurfaceSpec } from '../storage/volSurfaces';
import { describeVolCell, describeVolToolError } from './volToolErrors';

const surface = {
  id: 'eur_cube',
  payload_type: 'SwaptionVolSpec',
  base: { shape: 'SmileCube3D' },
  axes_expiries: [{ n: 1, unit: 'Years' }, { n: 2, unit: 'Years' }],
  axes_tenors: [{ n: 5, unit: 'Years' }, { n: 10, unit: 'Years' }],
  axes_strikes: [-0.005, 0, 0.005],
} as VolSurfaceSpec;

describe('describeVolCell', () => {
  it('labels grid coordinates with the surface axes', () => {
    expect(describeVolCell('vols', [1, 0, 2], surface)).toBe('vol at 2Y x 5Y, strike +50bp');
    expect(describeVolCell('alpha', [0, 1], surface)).toBe('SABR alpha at 1Y x 10Y');
  });
  it('falls back to raw coordinates without the surface', () => {
    expect(describeVolCell('vols', [3, 4])).toBe('vol cell [3, 4]');
  });
});

describe('describeVolToolError', () => {
  it('names the cell and the quote for a missing vol-cell quote', () => {
    const msg = describeVolToolError(
      {
        code: 'vol_tool_quote_resolution_failed',
        error: 'Could not resolve 1 quote id(s)',
        details: [
          { quote_id: 'EUR.SWPTN.2Y5Y.ATM', used_in: 'vol_surface_cell', vol_surface: 'eur_cube', field: 'vols', cell: [1, 0, 1], as_of: '2025-01-15' },
        ],
      },
      [surface],
    );
    expect(msg).toContain('Surface "eur_cube": vol at 2Y x 5Y, strike ATM is linked to quote EUR.SWPTN.2Y5Y.ATM, which has no market-data value on 2025-01-15.');
    expect(msg).toMatch(/Add the value for that date in Market Data/);
  });

  it('describes curve quotes and invalid cells', () => {
    expect(
      describeVolToolError({
        code: 'vol_tool_quote_resolution_failed',
        error: 'x',
        details: [{ quote_id: 'USD.IRS.5Y', used_in: 'curve', as_of: '2025-01-15' }],
      }),
    ).toMatch(/A curve point is linked to quote USD.IRS.5Y/);
    expect(
      describeVolToolError(
        {
          code: 'vol_tool_surface_invalid_cell',
          error: 'x',
          details: [{ vol_surface: 'eur_cube', field: 'vols', cell: [0, 0, 0], reason: 'cell has neither a numeric value nor a quote id' }],
        },
        [surface],
      ),
    ).toMatch(/Surface "eur_cube": vol at 1Y x 5Y, strike -50bp: cell has neither/);
  });

  it('prefixes the other typed codes and passes unknown codes through', () => {
    expect(describeVolToolError({ code: 'vol_tool_surface_unsupported', error: 'OptionletVolSpec' })).toMatch(/not supported by the vol tools: OptionletVolSpec/);
    expect(describeVolToolError({ code: 'vol_tool_translation_failed', error: 'bad interp' })).toMatch(/could not be prepared for the engine: bad interp/);
    expect(describeVolToolError({ code: 'vol_tool_invalid_request', error: 'bad date' })).toBe('The request was rejected: bad date');
    expect(describeVolToolError({ code: 'engine_error', error: 'raw' })).toBe('raw');
  });
});
