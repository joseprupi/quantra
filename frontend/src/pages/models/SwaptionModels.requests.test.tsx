// Hull-White calibration: request snapshot.
//
// Pins the body the Swaption models page posts to
// `/v1/calibrate-swaption-model` for an ATM matrix surface, recorded before
// the vol workbench learned to open this page with a surface preselected
// (`?vol_surface=`), so that change is checked to leave the request alone.
// Only the storage / transport edges are mocked.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }));

const swapPoint = (n: number, rate: number) => ({
  type: 'SwapHelper',
  point: {
    rate,
    tenor: { n, unit: 'Years' },
    calendar: 'TARGET',
    sw_fixed_leg_frequency: 'Annual',
    sw_fixed_leg_convention: 'ModifiedFollowing',
    sw_fixed_leg_day_counter: 'Thirty360',
    sw_floating_leg_index: 'EURIBOR_6M',
    float_index: { id: 'EURIBOR_6M' },
    spread: 0,
    fwd_start: { n: 0, unit: 'Days' },
  },
});
const DISCOUNT = {
  id: 'eur_disc',
  name: 'EUR disc',
  day_counter: 'Actual365Fixed',
  interpolator: 'LogLinear',
  bootstrap_trait: 'Discount',
  reference_date: '2025-01-15',
  points: [swapPoint(2, 0.025), swapPoint(10, 0.028), swapPoint(30, 0.03)],
};
const Y = (n: number) => ({ n, unit: 'Years' });
const SURFACE = {
  id: 'swpt_atm',
  payload_type: 'SwaptionVolSpec',
  base: { reference_date: '2025-01-15', calendar: 'TARGET', business_day_convention: 'ModifiedFollowing', day_counter: 'Actual365Fixed', volatility_type: 'Normal', shape: 'AtmMatrix2D' },
  axes_expiries: [Y(1), Y(5)],
  axes_tenors: [Y(2), Y(10)],
  grid: [[0.0081, 0.0079], [0.0077, 0.0075]],
};

vi.mock('../../hooks/useAsOfDate', () => ({ useAsOfDate: () => ({ asOfDate: '2025-01-15', setAsOfDate: vi.fn() }) }));
vi.mock('../../lib/api/orchestrator', () => ({ orchestratorPost: postMock }));
vi.mock('../../lib/storage/volSurfaces', () => ({ getVolSurfaces: () => [JSON.parse(JSON.stringify(SURFACE))] }));
vi.mock('../../components/products/CurveSetSelector', () => ({
  default: function Stub({ curveRole, onChangeCurve }: { curveRole: string; onChangeCurve: (id: string, c: unknown) => void }) {
    useEffect(() => {
      if (curveRole === 'discount') onChangeCurve(DISCOUNT.id, DISCOUNT);
    }, []);
    return null;
  },
}));
vi.mock('../../components/curves/IndexPicker', () => ({ default: () => null }));
vi.mock('../../lib/storage/indices', async () => {
  const actual = await vi.importActual<typeof import('../../lib/storage/indices')>('../../lib/storage/indices');
  const indices = [{
    id: 'EURIBOR_6M',
    type: 'IBOR',
    family: 'Euribor',
    tenor_number: 6,
    tenor_time_unit: 'Months',
    fixing_days: 2,
    calendar: 'TARGET',
    business_day_convention: 'ModifiedFollowing',
    day_counter: 'Actual360',
    end_of_month: false,
    currency: 'EUR',
  }];
  return { ...actual, indexStore: { getAll: () => Promise.resolve(JSON.parse(JSON.stringify(indices))) } };
});

import SwaptionModels from './SwaptionModels';

describe('Swaption models request snapshots', () => {
  beforeEach(() => {
    postMock.mockReset();
    postMock.mockResolvedValue({ ok: true, data: { model_id: 'hw_test', hw_a: 0.03, hw_sigma: 0.01, rmse: 0.0001 }, duration_ms: 1, requestId: 'rid' });
  });
  afterEach(cleanup);

  it('Hull-White calibration on an ATM matrix', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <SwaptionModels model={{ id: 'hw_test' }} isNew onChange={() => {}} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByDisplayValue('swpt_atm')).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 50));
    await user.click(screen.getByRole('button', { name: /Calibrate Hull-White Model/ }));
    await waitFor(() => expect(postMock).toHaveBeenCalled());
    expect(postMock.mock.calls[0][0]).toBe('/v1/calibrate-swaption-model');
    expect(postMock.mock.calls[0][1]).toMatchSnapshot();
  });

  it('opened from the Vol workbench with ?vol_surface=: the surface is preselected, the request is the same', async () => {
    const user = userEvent.setup();
    const bodies: unknown[] = [];
    for (const entry of ['/models/swaption/new', '/models/swaption/new?vol_surface=swpt_atm']) {
      postMock.mockClear();
      const view = render(
        <MemoryRouter initialEntries={[entry]}>
          <SwaptionModels model={{ id: 'hw_test' }} isNew onChange={() => {}} />
        </MemoryRouter>,
      );
      await waitFor(() => expect(screen.getByDisplayValue('swpt_atm')).toBeInTheDocument());
      await new Promise((r) => setTimeout(r, 50));
      await user.click(screen.getByRole('button', { name: /Calibrate Hull-White Model/ }));
      await waitFor(() => expect(postMock).toHaveBeenCalled());
      bodies.push(postMock.mock.calls[0][1]);
      view.unmount();
    }
    expect(bodies[1]).toEqual(bodies[0]);
  });
});
