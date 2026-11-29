// The market fields of the Forwards step: discounting and dividend curve
// selects with the date guard (curves dated on or before the sheet's as-of
// first, later ones greyed with the reason, a message when one is selected),
// no sheet-specific scaffolding (no flat-curve button, no zero-curve hint).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import MarketFields, { EMPTY_MARKET, marketCurveProblems, sheetFilterFields } from './MarketFields';
import { curveDateProblem, partitionCurvesByDate } from './CurveSelect';
import type { Curve } from '../../../../lib/types';

const curve = (id: string, reference_date: string, extra: Partial<Curve> = {}) =>
  ({ id, name: `Curve ${id}`, currency: 'USD', role: 'discount', reference_date, points: [{}], ...extra }) as unknown as Curve;
const CURVES = [curve('late', '2026-11-12'), curve('ok', '2026-10-22'), curve('early', '2026-01-02')];

describe('market fields', () => {
  afterEach(() => cleanup());

  it('date guard: curves dated after the as-of are separated with the reason', () => {
    const { usable, unusable } = partitionCurvesByDate(CURVES, '2026-10-22', "the sheet's as-of");
    expect(usable.map((c) => c.id)).toEqual(['ok', 'early']);
    expect(unusable).toEqual([{ curve: CURVES[0], reason: "dated 2026-11-12, after the sheet's as-of 2026-10-22" }]);
    expect(curveDateProblem(curve('x', ''), '2026-10-22', 'today')).toBeNull();
    expect(curveDateProblem(curve('x', ''), '2026-10-22', 'today', { requireDate: true })).toBe('no reference date');
  });

  it('options: usable curves first, later ones disabled with the reason', () => {
    render(<MarketFields value={EMPTY_MARKET} onChange={vi.fn()} asOf="2026-10-22" curves={CURVES} />);
    const select = screen.getByTestId('eq-discount-curve') as HTMLSelectElement;
    const values = Array.from(select.options).map((o) => o.value);
    expect(values).toEqual(['', 'ok', 'early', 'late']);
    const late = select.querySelector('option[value="late"]') as HTMLOptionElement;
    expect(late.disabled).toBe(true);
    expect(late.textContent).toContain("dated 2026-11-12, after the sheet's as-of 2026-10-22");
    expect(screen.getByTestId('eq-dividend-curve')).toHaveTextContent('Implied from the quotes');
  });

  it('a preselected curve dated after the as-of shows the guard message', () => {
    const value = { ...EMPTY_MARKET, discountingCurveId: 'late', dividendCurveId: 'late' };
    render(<MarketFields value={value} onChange={vi.fn()} asOf="2026-10-22" curves={CURVES} />);
    expect(screen.getByTestId('eq-discount-curve-date-guard')).toHaveTextContent("dated 2026-11-12, after the sheet's as-of 2026-10-22");
    expect(screen.getByTestId('eq-dividend-curve-date-guard')).toBeInTheDocument();
    expect(marketCurveProblems(CURVES, value, '2026-10-22')).toEqual({
      discount: "dated 2026-11-12, after the sheet's as-of 2026-10-22",
      dividend: "dated 2026-11-12, after the sheet's as-of 2026-10-22",
    });
    expect(marketCurveProblems(CURVES, { ...value, discountingCurveId: 'ok', dividendCurveId: '' }, '2026-10-22')).toEqual({ discount: null, dividend: null });
  });

  it('picking curves; no sheet scaffolding', () => {
    const onChange = vi.fn();
    render(<MarketFields value={EMPTY_MARKET} onChange={onChange} asOf="2026-10-22" curves={CURVES} />);
    fireEvent.change(screen.getByTestId('eq-discount-curve'), { target: { value: 'ok' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ discountingCurveId: 'ok' }));
    fireEvent.change(screen.getByTestId('eq-dividend-curve'), { target: { value: 'early' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ dividendCurveId: 'early' }));
    expect(screen.queryByTestId('eq-sheet-rates')).toBeNull();
    expect(screen.queryByTestId('eq-sheet-flat-curve')).toBeNull();
    expect(screen.queryByTestId('eq-sheet-zero-curve')).toBeNull();
  });

  it('the quote filter a sheet needs fills the filter fields; none = engine defaults', () => {
    expect(sheetFilterFields({ max_relative_spread: 0.15 })).toEqual({ max_relative_spread: '0.15', min_quotes_per_expiry: '', moneyness_window: '' });
    expect(sheetFilterFields(null)).toEqual(EMPTY_MARKET.filter);
  });
});
