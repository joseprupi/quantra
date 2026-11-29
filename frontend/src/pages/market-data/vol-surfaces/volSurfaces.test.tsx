// Volatility → Vol surfaces: the list (every kind, human labels, filters,
// links), the detail page (summary per kind, constant surfaces editable,
// Used by, Open in workbench / Validate links), the menu and the deep links.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

type Row = { id: string; name: string; kind: string; payload: Record<string, unknown>; version: number; created_at: string; updated_at: string; deleted_at: string | null };
const T = '2026-11-20T10:00:00Z';

const store = vi.hoisted(() => ({
  rows: [] as Row[],
  dependents: {} as Record<string, Array<{ entity: string; id: string; name: string; match: string }>>,
  calls: [] as Array<{ method: string; path: string; body?: unknown }>,
}));

vi.mock('../../../lib/api/orchestrator', async orig => {
  const ok = (data: unknown) => Promise.resolve({ ok: true, data, duration_ms: 1 });
  const notFound = () => Promise.resolve({ ok: false, httpStatus: 404, duration_ms: 1, envelope: { error: 'Not found', code: 'not_found' } });
  const live = () => store.rows.filter(r => !r.deleted_at);
  return {
    ...(await orig<typeof import('../../../lib/api/orchestrator')>()),
    orchestratorGet: (path: string) => {
      store.calls.push({ method: 'GET', path });
      const [p, q = ''] = path.split('?');
      if (p === '/v1/vol-surfaces') {
        const params = new URLSearchParams(q);
        const items = params.get('deleted') === 'only' ? store.rows.filter(r => r.deleted_at) : live();
        return ok({ items, page: { limit: 200, offset: 0, has_more: false } });
      }
      const dep = p.match(/^\/v1\/vol-surfaces\/([^/]+)\/dependents$/);
      if (dep) return ok({ items: store.dependents[dep[1]] ?? [] });
      if (/\/versions$/.test(p)) return ok({ items: [] });
      const one = p.match(/^\/v1\/vol-surfaces\/([^/]+)$/);
      if (one) {
        const row = live().find(r => r.id === one[1]);
        return row ? ok(row) : notFound();
      }
      return ok({ items: [], page: { has_more: false } });
    },
    orchestratorPost: (path: string, body: Record<string, unknown>) => {
      store.calls.push({ method: 'POST', path, body });
      if (path === '/v1/vol-surfaces') {
        const row: Row = { id: `00000000-0000-4000-8000-00000000009${store.rows.length}`, name: String(body.name), kind: String(body.kind), payload: body.payload as Record<string, unknown>, version: 1, created_at: T, updated_at: T, deleted_at: null };
        store.rows.push(row);
        return ok(row);
      }
      const restore = path.match(/^\/v1\/vol-surfaces\/([^/]+):restore$/);
      if (restore) {
        const row = store.rows.find(r => r.id === restore[1])!;
        row.deleted_at = null;
        return ok(row);
      }
      return ok({});
    },
    orchestratorPatch: (path: string, body: Record<string, unknown>) => {
      store.calls.push({ method: 'PATCH', path, body });
      const id = path.split('/').pop()!;
      const row = store.rows.find(r => r.id === id)!;
      Object.assign(row, body, { version: row.version + 1 });
      return ok(row);
    },
    orchestratorDelete: (path: string) => {
      store.calls.push({ method: 'DELETE', path });
      const row = store.rows.find(r => r.id === path.split('/').pop())!;
      row.deleted_at = T;
      return Promise.resolve({ ok: true, data: null, duration_ms: 1 });
    },
  };
});
vi.mock('../../../lib/asOfDate', async orig => ({
  ...(await orig<typeof import('../../../lib/asOfDate')>()),
  getAsOfDate: () => '2026-11-19',
}));

import VolSurfacesList from './VolSurfacesList';
import VolSurfaceEditor from './VolSurfaceEditor';
import { surfaceTypeLabel, validateHref, workbenchHref } from './volSurfaceRows';

const ID = {
  constSwo: '11111111-1111-4111-8111-111111111111',
  matrix: '22222222-2222-4222-8222-222222222222',
  svi: '33333333-3333-4333-8333-333333333333',
  eqConst: '44444444-4444-4444-8444-444444444444',
};

function seed() {
  const row = (id: string, name: string, kind: string, payload: Record<string, unknown>): Row => ({ id, name, kind, payload, version: 2, created_at: T, updated_at: T, deleted_at: null });
  store.rows = [
    row(ID.constSwo, 'EUR swaption flat', 'SwaptionVolSpec', { base: { reference_date: '2026-11-19', constant_vol: 0.0072, volatility_type: 'Normal', calendar: 'TARGET', day_counter: 'Actual365Fixed' } }),
    row(ID.matrix, 'eur_atm', 'SwaptionVolSpec', {
      id: 'eur_atm',
      local_id: 'eur_atm',
      base: { reference_date: '2026-11-18', shape: 'AtmMatrix2D', volatility_type: 'Normal' },
      axes_expiries: [{ n: 1, unit: 'Years' }, { n: 2, unit: 'Years' }],
      axes_tenors: [{ n: 5, unit: 'Years' }],
      grid: [[0.0071], [{ quoteId: 'EUR.SWPTN.2Y5Y' }]],
    }),
    row(ID.svi, 'SPX SviPerExpiry svi 2026-10-22', 'SviVolSpec', {
      base: { reference_date: '2026-10-22', calendar: 'NullCalendar' },
      slices: [{ expiry: '2026-11-20', forward: 6800, a: 0.01, b: 0.1, sigma: 0.2, rho: -0.7, m: 0.01 }],
      provenance: { method: 'SviPerExpiry', underlying_id: 'SPX', as_of_date: '2026-10-22', spot: 6790, engine_version: '0.17.0' },
    }),
    row(ID.eqConst, 'Equity flat 20%', 'BlackVolSpec', { base: { reference_date: '2026-11-20', constant_vol: 0.2 } }),
  ];
  store.dependents = {
    [ID.constSwo]: [{ entity: 'swaption', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'EUR 1Y x 5Y payer', match: 'id' }],
  };
  store.calls = [];
}

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
}

const renderAt = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/vol-surfaces" element={<VolSurfacesList />} />
        <Route path="/vol-surfaces/:id" element={<VolSurfaceEditor />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

afterEach(cleanup);
beforeEach(seed);

describe('surface kinds and links', () => {
  it('labels every kind in plain words and links each family to its workbench area', () => {
    const [c, m, s, e] = store.rows;
    expect(surfaceTypeLabel(c)).toBe('Swaption · constant');
    expect(surfaceTypeLabel(m)).toBe('Swaption · ATM matrix');
    expect(surfaceTypeLabel(s)).toBe('Equity · SVI');
    expect(surfaceTypeLabel(e)).toBe('Equity · constant');
    expect(surfaceTypeLabel({ kind: 'SsviVolSpec', payload: {} })).toBe('Equity · eSSVI');
    expect(surfaceTypeLabel({ kind: 'SwaptionVolSpec', payload: { base: { shape: 'SabrParams' } } })).toBe('Swaption · SABR parameters');
    expect(surfaceTypeLabel({ kind: 'BlackVolSpec', payload: { base: { shape: 'SmileCube3D' }, provenance: {} } })).toBe('Equity · calibrated grid');
    // Portal shapes open by business id in the swaption area; engine fits in the equity area.
    expect(workbenchHref(m)).toBe('/vol-workbench?surface=eur_atm');
    expect(workbenchHref(c)).toBe('/vol-workbench?surface=EUR%20swaption%20flat');
    expect(workbenchHref(s)).toBe(`/vol-workbench?area=equity&vol_surface=${ID.svi}`);
    expect(validateHref(s)).toBe(`/vol-workbench?area=equity&vol_surface=${ID.svi}&step=validate`);
    expect(validateHref(m)).toBeUndefined();
  });
});

describe('VolSurfacesList', () => {
  it('lists every saved surface with kind, underlying, date, version; filters by family', async () => {
    renderAt('/vol-surfaces');
    const table = await screen.findByTestId('vol-surfaces-list');
    await within(table).findByText('SPX SviPerExpiry svi 2026-10-22');
    expect(within(table).getAllByTestId('vs-kind-chip').map(c => c.textContent)).toEqual(
      expect.arrayContaining(['Swaption · constant', 'Swaption · ATM matrix', 'Equity · SVI', 'Equity · constant']),
    );
    expect(within(table).getByText('SPX')).toBeInTheDocument();
    // Dated after the workspace As-Of (2026-11-19).
    expect(within(table).getByText('after As-Of')).toBeInTheDocument();
    expect(within(table).getByRole('link', { name: 'eur_atm' })).toHaveAttribute('href', `/vol-surfaces/${ID.matrix}`);
    expect(screen.getByTestId('entity-list-new')).toHaveAttribute('href', '/vol-workbench?surface=new');

    await userEvent.selectOptions(screen.getByTestId('vs-family-filter'), 'equity');
    await waitFor(() => expect(within(table).queryByText('eur_atm')).not.toBeInTheDocument());
    expect(within(table).getByText('Equity flat 20%')).toBeInTheDocument();
  });
});

describe('VolSurfaceEditor', () => {
  it('shows an engine fit read-only with its slices, provenance and the workbench / validate links', async () => {
    renderAt(`/vol-surfaces/${ID.svi}`);
    expect(await screen.findByTestId('entity-title')).toHaveTextContent('SPX SviPerExpiry svi 2026-10-22');
    expect(screen.getByTestId('vs-readonly-note')).toBeInTheDocument();
    expect(within(screen.getByTestId('vs-slices')).getByText('-0.7')).toBeInTheDocument();
    expect(screen.getByTestId('vs-provenance')).toHaveTextContent('SviPerExpiry');
    expect(screen.getByTestId('vs-open-workbench')).toHaveAttribute('href', `/vol-workbench?area=equity&vol_surface=${ID.svi}`);
    expect(screen.getByTestId('vs-validate')).toHaveAttribute('href', `/vol-workbench?area=equity&vol_surface=${ID.svi}&step=validate`);
    expect(await screen.findByText('Nothing saved uses it.')).toBeInTheDocument();
  });

  it('shows a matrix grid with linked cells', async () => {
    renderAt(`/vol-surfaces/${ID.matrix}`);
    const grid = await screen.findByTestId('vs-grid');
    expect(grid).toHaveTextContent('0.0071');
    expect(grid).toHaveTextContent('→ EUR.SWPTN.2Y5Y');
    expect(screen.getByTestId('vs-open-workbench')).toHaveAttribute('href', '/vol-workbench?surface=eur_atm');
    expect(screen.queryByTestId('vs-validate')).not.toBeInTheDocument();
  });

  it('edits a constant surface, saves with a PATCH, and lists what uses it', async () => {
    const user = userEvent.setup();
    renderAt(`/vol-surfaces/${ID.constSwo}`);
    const vol = await screen.findByTestId('vs-constant-vol');
    expect(vol).toHaveValue('72');
    const item = await screen.findByTestId('vs-used-by-item');
    expect(within(item).getByRole('link', { name: 'EUR 1Y x 5Y payer' })).toHaveAttribute('href', '/products/swaption/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    await user.clear(vol);
    await user.type(vol, '80');
    await waitFor(() => expect(screen.getByTestId('entity-status')).toHaveTextContent('Unsaved changes'));
    await user.click(screen.getByTestId('entity-save'));
    await waitFor(() => expect(store.calls.some(c => c.method === 'PATCH')).toBe(true));
    const patch = store.calls.find(c => c.method === 'PATCH')!;
    expect(patch.path).toBe(`/v1/vol-surfaces/${ID.constSwo}`);
    expect((patch.body as { payload: { base: { constant_vol: number; calendar: string } } }).payload.base).toMatchObject({ constant_vol: 0.008, calendar: 'TARGET' });
    await waitFor(() => expect(screen.getByTestId('entity-status')).toHaveTextContent('Saved'));
  });

  it('says not found for an unknown id, and sends /new to the workbench', async () => {
    renderAt('/vol-surfaces/99999999-9999-4999-8999-999999999999');
    expect(await screen.findByText(/Vol surface not found/)).toBeInTheDocument();
    cleanup();
    renderAt('/vol-surfaces/new');
    expect(await screen.findByTestId('where')).toHaveTextContent('/vol-workbench?surface=new');
  });
});

describe('Validate from the list: the surface brings its input', () => {
  it('links the sheet / cube a surface records in its provenance', () => {
    const eq = { id: 'e1', name: 'SPX svi', kind: 'SviVolSpec', payload: { slices: [], provenance: { method: 'SviPerExpiry', input_sheet_id: 'sheet-9' } } } as never;
    expect(validateHref(eq)).toBe('/vol-workbench?area=equity&vol_surface=e1&sheet=sheet-9&step=validate');
    const sw = { id: 's1', name: 'EUR cube', kind: 'SwaptionVolSpec', payload: { base: { shape: 'SmileCube3D' }, provenance: { input_sheet_id: 'cube-1' } } } as never;
    expect(validateHref(sw)).toBe('/vol-workbench?vol_surface=s1&step=validate');
    const old = { id: 's2', name: 'EUR atm', kind: 'SwaptionVolSpec', payload: { base: { shape: 'AtmMatrix2D' } } } as never;
    expect(validateHref(old)).toBeUndefined();
  });
});
