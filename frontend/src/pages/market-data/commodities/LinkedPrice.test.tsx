// Switching a price between typed and linked never loses what the row had,
// and coming back to the original link gives back the original body (not dirty).
import { describe, expect, it } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LinkedPrice, { remember, toLinked, toTyped, type LinkedPriceChange } from './LinkedPrice';
import { curveBodyFromForm, curveFormFromApi } from './curveForm';
import type { CommodityCurveResponse, ResolvedPriceQuote } from '../../../lib/api/commodities';

const ID = 'USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE';
const RESOLVED: ResolvedPriceQuote = { field: 'contract.months[0]', path: 'contract.months[0].quote_id', quote_id: ID, value: 3.6, date: '2026-11-13', source: 'manual', month: '2026-12' };

describe('row memory (pure)', () => {
  it('link → value → link → value keeps the series and the value', () => {
    const known = new Set([ID]);
    let row: LinkedPriceChange = { price: null, quoteId: ID };
    let mem = remember({}, row, { quoteId: ID, value: 3.6 });
    row = toTyped(mem);
    expect(row).toEqual({ price: 3.6, quoteId: undefined });
    mem = remember(mem, row);
    row = toLinked(mem, null, known);
    expect(row).toEqual({ price: null, quoteId: ID });
    mem = remember(mem, row);
    row = toTyped(mem);
    expect(row.price).toBe(3.6);
    // A value typed by the user wins over the value read.
    mem = remember(mem, { price: 3.75, quoteId: undefined });
    row = toLinked(mem, null, known);
    mem = remember(mem, row);
    expect(toTyped(mem).price).toBe(3.75);
    // Nothing remembered: empty, and the naming-rule id only when it exists.
    expect(toTyped({})).toEqual({ price: null, quoteId: undefined });
    expect(toLinked({}, ID, known).quoteId).toBe(ID);
    expect(toLinked({}, 'USD.COMMOD.X.FUT.2027-01.PRICE', known).quoteId).toBe('');
  });
});

function Harness({ initial, resolved }: { initial: LinkedPriceChange; resolved?: ResolvedPriceQuote }) {
  const [row, setRow] = useState(initial);
  return (
    <MemoryRouter>
      <LinkedPrice
        label="Price 2026-12"
        testId="p"
        price={row.price}
        quoteId={row.quoteId}
        onChange={setRow}
        series={[{ id: ID, currency: 'USD', contract: 'SYN_GAS', instrument: 'FUT', period: '2026-12' }]}
        seriesKnown={new Set([ID])}
        seriesLoading={false}
        proposedId={null}
        resolved={row.quoteId === ID ? resolved : undefined}
        contract="SYN_GAS"
      />
      <output data-testid="state">{JSON.stringify(row)}</output>
    </MemoryRouter>
  );
}

describe('LinkedPrice toggle', () => {
  it('round trip in the page: the read value comes back typed, the series comes back linked', () => {
    render(<Harness initial={{ price: null, quoteId: ID }} resolved={RESOLVED} />);
    expect(screen.getByTestId('p-resolved').textContent).toBe('read 3.6 on 2026-11-13');
    fireEvent.click(screen.getByTestId('p-unlink'));
    expect((screen.getByTestId('p') as HTMLInputElement).value).toBe('3.6');
    fireEvent.click(screen.getByTestId('p-link'));
    expect((screen.getByTestId('p-series') as HTMLSelectElement).value).toBe(ID);
    expect(screen.getByTestId('p-resolved')).toBeTruthy();
    fireEvent.click(screen.getByTestId('p-unlink'));
    expect((screen.getByTestId('p') as HTMLInputElement).value).toBe('3.6');
    fireEvent.click(screen.getByTestId('p-link'));
    expect(JSON.parse(screen.getByTestId('state').textContent ?? '{}')).toEqual({ price: null, quoteId: ID });
  });

  it('back to the original link gives the original body (the editor is not dirty)', () => {
    const stored = {
      id: 'c',
      name: 'G',
      currency: 'USD',
      as_of_date: '2026-11-13',
      contract: { id: 'SYN_GAS', pricing_calendar: 'WeekendsOnly', pricing_holidays: [], months: [{ month: '2026-12', last_trade_date: '2026-12-31', quote_id: ID }], fixings: [] },
      average_quotes: [],
      extrapolate_flat: false,
    } as unknown as CommodityCurveResponse;
    const form = curveFormFromApi(stored);
    const mem = remember({}, { price: null, quoteId: ID }, { quoteId: ID, value: 3.6 });
    const typed = { ...form, months: [{ ...form.months[0], ...toTyped(mem) }] };
    expect(JSON.stringify(curveBodyFromForm(typed))).not.toBe(JSON.stringify(curveBodyFromForm(form)));
    const back = { ...typed, months: [{ ...typed.months[0], ...toLinked(remember(mem, toTyped(mem)), null, new Set([ID])) }] };
    expect(JSON.stringify(curveBodyFromForm(back))).toBe(JSON.stringify(curveBodyFromForm(form)));
  });
});

describe('a link to a series that does not exist', () => {
  it('says so with the prefilled Quote Book link, even when the build also reports the value missing', () => {
    const missingId = 'USD.COMMOD.SYN_GAS.FUT.2030-01.PRICE';
    render(
      <MemoryRouter>
        <LinkedPrice
          label="Price 2030-01"
          testId="p"
          price={null}
          quoteId={missingId}
          onChange={() => undefined}
          series={[]}
          seriesKnown={new Set()}
          seriesLoading={false}
          missing={{ quoteId: missingId, asOf: '2026-11-13', field: 'contract.months[0]' }}
          contract="SYN_GAS"
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('p-no-series').textContent).toMatch(/does not exist in market data/);
    expect(screen.getByTestId('p-create-series').getAttribute('href')).toBe(`/quote-book?new=${missingId}&asset_class=COMMOD&units=price&currency=USD`);
    expect(screen.getByTestId('p-type-instead')).toBeTruthy();
    expect(screen.queryByTestId('p-missing')).toBeNull();
  });
});
