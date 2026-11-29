// Every product's by-reference price body keeps `market_snapshot_id` (the
// by-reference arm rebuilds a minimal body); the inline envelope passes it
// through as is.
import { describe, expect, it } from 'vitest';
import { buildCdsPriceBody } from './cdsPricingService';
import { buildFixedBondPriceBody, buildFloatingBondPriceBody } from './bondPricingService';
import { buildSwaptionPriceBody } from './swaptionPricingService';
import { buildEquityOptionPriceBody } from './equityOptionPricingService';
import { buildSwapsInflationPriceBody } from './swapsInflationPricingService';
import { buildIrSwapPriceBody } from './irSwapPricingService';

const AS_OF = '2026-11-19';

describe('market_snapshot_id on price bodies', () => {
  it.each([
    ['ir swap', buildIrSwapPriceBody, { swap_id: 'x' }],
    ['cds', buildCdsPriceBody, { cds_id: 'x' }],
    ['fixed bond', buildFixedBondPriceBody, { bond_id: 'x' }],
    ['floating bond', buildFloatingBondPriceBody, { bond_id: 'x' }],
    ['swaption', buildSwaptionPriceBody, { swaption_id: 'x' }],
    ['equity option', buildEquityOptionPriceBody, { equity_option_id: 'x' }],
    ['inflation swap', buildSwapsInflationPriceBody, { swap_id: 'x' }],
  ] as const)('%s: by reference', (_name, build, ref) => {
    const body = build({ ...ref, as_of: AS_OF, market_snapshot_id: 'snap-1' }, AS_OF);
    expect(body).toMatchObject({ ...ref, as_of: AS_OF, market_snapshot_id: 'snap-1' });
    expect(build({ ...ref, as_of: AS_OF }, AS_OF)).not.toHaveProperty('market_snapshot_id');
  });

  it('inline envelopes pass it through', () => {
    const inline = { cds: { notional: 1 }, as_of: AS_OF, curves: [], market_snapshot_id: 'snap-1' };
    expect(buildCdsPriceBody(inline, AS_OF)).toEqual(inline);
  });
});
