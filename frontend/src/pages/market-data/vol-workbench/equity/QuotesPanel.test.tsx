// Quotes step: the missing-spot message on a licensed sheet and the
// "spot from" label in the loaded-sheet summary. Orchestrator mocked.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import sheetExcerpt from './fixtures/synthetic_ndx_like_sheet_excerpt.json';

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }));
vi.mock('../../../../lib/api/orchestrator', () => ({ orchestratorGet: getMock, orchestratorPost: postMock }));

import QuotesPanel from './QuotesPanel';
import type { SheetResponse } from './types';

const catalog = {
  licensed: true,
  items: [{ underlying: 'NDX', underlying_id: 'NDX', quote_dates: [{ quote_date: '2024-03-15', roots: [{ root: 'NDX', rows: 10, expiries: 2, last_expiry: '2024-06-21' }] }] }],
};

describe('QuotesPanel spot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => cleanup());

  it('shows the actionable missing-spot message and focuses Spot override', async () => {
    getMock.mockImplementation(async (path: string) => {
      if (path === '/v1/option-quotes/underlyings') return { ok: true, data: catalog, duration_ms: 1 };
      return {
        ok: false,
        envelope: { code: 'option_quotes_invalid', error: 'no usable underlying price column for the spot; give spot' },
        httpStatus: 422,
        duration_ms: 1,
      };
    });
    render(<MemoryRouter><QuotesPanel loaded={null} onLoaded={vi.fn()} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('eq-load-sheet'));
    const msg = await screen.findByTestId('eq-spot-missing');
    expect(msg).toHaveTextContent(
      'The licensed file has no underlying price for NDX. Enter the index close for 2024-03-15 in Spot override, or load index closes into market data.',
    );
    expect(msg).toHaveTextContent('no usable underlying price column for the spot; give spot');
    const input = screen.getByTestId('eq-spot-override');
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('aria-invalid', 'true');
  });

  it('labels where the spot came from', () => {
    getMock.mockResolvedValue({ ok: false, envelope: { code: 'option_quotes_unavailable', error: 'x' }, httpStatus: 503, duration_ms: 1 });
    const data = {
      as_of_date: '2024-03-15',
      spot: { id: 'NDX_SPOT', kind: 'Price', value: 18000, quote_type: 'Curve' },
      sheet: sheetExcerpt,
      source: { spot_from: 'index_close:NDX.CLOSE@2024-03-15', source: 'licensed', license: 'x', licensed: true },
      licensed: true,
    } as unknown as SheetResponse;
    render(<MemoryRouter><QuotesPanel loaded={{ selection: { kind: 'pasted', parsed: data }, data } as never} onLoaded={vi.fn()} /></MemoryRouter>);
    expect(screen.getByTestId('eq-spot-from')).toHaveTextContent('spot from: index close NDX.CLOSE 2024-03-15');
  });
});
