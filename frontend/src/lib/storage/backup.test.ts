// Backup export and import: complete, additive, idempotent, references kept.
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** In-memory stand-ins for every store the backup reads and writes. */
const db = vi.hoisted(() => {
  let seq = 0;
  const state = {
    curves: [] as any[],
    curveSets: [] as any[],
    indices: [] as any[],
    credit: [] as any[],
    surfaces: [] as any[],
    models: [] as any[],
    fixed: [] as any[],
    floating: [] as any[],
    swaps: [] as any[],
    sheets: [] as any[],
    ccurves: [] as any[],
    spots: [] as any[],
    cswaps: [] as any[],
    failCurveNamed: '' as string,
  };
  const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  return { state, uuid, reset: () => {
    seq = 0;
    for (const k of Object.keys(state) as Array<keyof typeof state>) (state as any)[k] = k === 'failCurveNamed' ? '' : [];
  } };
});

vi.mock('./curves', () => ({
  refreshCurves: async () => db.state.curves,
  getSavedCurves: () => db.state.curves,
  generateId: () => 'curve_draft',
  saveCurve: async (c: any) => {
    if (c.name === db.state.failCurveNamed) throw Object.assign(new Error('bad curve'), { code: 'validation_error' });
    const saved = { ...c, id: db.uuid() };
    db.state.curves.push(saved);
    return saved;
  },
}));
vi.mock('./curveSets', () => ({
  refreshCurveSets: async () => db.state.curveSets,
  getSavedCurveSets: () => db.state.curveSets,
  generateCurveSetId: () => 'set_draft',
  saveCurveSet: async (cs: any) => {
    const saved = { ...cs, id: db.uuid() };
    db.state.curveSets.push(saved);
    return saved;
  },
}));
vi.mock('./indices', () => ({
  refreshIndices: async () => db.state.indices,
  indexStore: { getAll: async () => db.state.indices, save: async (i: any) => void db.state.indices.push(i) },
}));
vi.mock('./creditCurves', () => ({
  refreshCreditCurves: async () => db.state.credit,
  getCreditCurves: () => db.state.credit,
  saveCreditCurve: async (c: any) => (db.state.credit.push(c), c),
}));
vi.mock('./volSurfaces', () => ({
  refreshVolSurfaces: async () => db.state.surfaces,
  getVolSurfaces: () => db.state.surfaces,
  saveVolSurface: async (s: any) => (db.state.surfaces.push(s), s),
}));
vi.mock('./swaptionModels', () => ({
  refreshSwaptionModels: async () => db.state.models,
  getSwaptionModels: () => db.state.models,
  saveSwaptionModel: async (m: any) => (db.state.models.push(m), m),
}));
vi.mock('./bonds', () => ({
  generateId: () => db.uuid(),
  fixedBondStore: { getAll: async () => db.state.fixed, save: async (b: any) => void db.state.fixed.push(b) },
  floatingBondStore: { getAll: async () => db.state.floating, save: async (b: any) => void db.state.floating.push(b) },
}));
vi.mock('./swaps', () => ({
  getIrSwaps: async () => db.state.swaps,
  saveIrSwap: async (request: any, opts?: any) => {
    db.state.swaps.push({ id: db.uuid(), name: opts?.name, request });
    return 'x';
  },
}));
vi.mock('./inflationSwaps', () => ({ getInflationSwaps: async () => [], saveInflationSwap: async () => 'x' }));
vi.mock('./swaptions', () => ({ getSwaptions: async () => [], saveSwaption: async () => 'x' }));
vi.mock('./cds', () => ({ getCdsItems: async () => [], saveCds: async () => 'x' }));
vi.mock('./equityOptions', () => ({ listEquityOptions: async () => [], saveEquityOption: async () => 'x' }));
vi.mock('../api/crud', () => {
  const page = (items: any[]) => ({ ok: true, data: { items, page: { has_more: false } }, duration_ms: 0 });
  const empty = { list: async () => page([]) };
  return {
    swapsIr: {
      list: async () =>
        page(db.state.swaps.map(e => ({ id: `row-${e.id}`, name: e.id, request: { __wrapper__: true, local_id: e.id, name: e.name, request: e.request, appId: e.appId } }))),
    },
    bondsFixed: { list: async () => page(db.state.fixed.map(b => ({ id: `row-${b.id}`, name: b.id, request: { ...b, __wrapper__: true, local_id: b.id } }))) },
    bondsFloating: { list: async () => page(db.state.floating.map(b => ({ id: `row-${b.id}`, name: b.id, request: { ...b, __wrapper__: true, local_id: b.id } }))) },
    swapsInflation: empty,
    swaptions: empty,
    cds: empty,
    equityOptions: empty,
    commodityCurves: commodityTable('ccurves'),
    commoditySpotPrices: commodityTable('spots'),
    commoditySwaps: commodityTable('cswaps'),
  };
  function commodityTable(key: 'ccurves' | 'spots' | 'cswaps') {
    return {
      list: async () => page(db.state[key].map(r => ({ ...r, created_at: 't', updated_at: 't', version: 1 }))),
      create: async (body: any) => {
        const row = { ...body, id: db.uuid() };
        db.state[key].push(row);
        return { ok: true, data: row, duration_ms: 0 };
      },
    };
  }
});
vi.mock('../api/optionSheets', () => ({
  listAllOptionSheets: async () => ({ ok: true, data: db.state.sheets, duration_ms: 0 }),
  getOptionSheetBody: async (id: string) => {
    const s = db.state.sheets.find(x => x.id === id);
    return { ok: true, data: { as_of_date: s.as_of_date, spot: { id: 'S', value: 100 }, sheet: { underlying_id: 'U', quotes: [] } }, duration_ms: 0 };
  },
  createOptionSheet: async (body: any) => {
    const s = { ...body, id: db.uuid(), as_of_date: body.sheet_json.as_of_date };
    db.state.sheets.push(s);
    return { ok: true, data: s, duration_ms: 0 };
  },
}));

import { buildBackup, importBackup, remapIds, reportTotals, type ExportData } from './backup';

beforeEach(() => db.reset());

function workspace() {
  db.state.indices.push({ id: 'SOFR', name: 'SOFR' });
  db.state.curves.push(
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'USD disc', points: [] },
    { id: 'aaaaaaaa-0000-4000-8000-000000000002', name: 'USD fwd', points: [], discount_curve_id: 'aaaaaaaa-0000-4000-8000-000000000001' },
  );
  db.state.curveSets.push({ id: 'set1', name: 'USD set', curve_refs: [{ id: 'r', curve_id: 'aaaaaaaa-0000-4000-8000-000000000002', role: 'forward' }] });
  db.state.swaps.push({ id: 's1', name: 'My swap', request: { curve_id: 'aaaaaaaa-0000-4000-8000-000000000001', rate: 0.03 }, appId: 'server-row' });
  db.state.fixed.push({ id: 'b1', name: 'My bond', discountCurveId: 'aaaaaaaa-0000-4000-8000-000000000001', appId: 'x', appGraph: {} });
  db.state.sheets.push(
    { id: 'os1', name: 'Sheet A', kind: 'synthetic', as_of_date: '2026-11-12', discount_curve_id: 'aaaaaaaa-0000-4000-8000-000000000001' },
    { id: 'os2', name: 'Licensed copy', kind: 'licensed_copy', as_of_date: '2026-11-12' },
  );
}

describe('backup export', () => {
  it('contains every entity type, option sheets with quotes, never licensed copies', async () => {
    workspace();
    const data = await buildBackup();
    expect(data.curves).toHaveLength(2);
    expect(data.curveSets).toHaveLength(1);
    expect(data.swaps).toHaveLength(1);
    expect(data.optionSheets).toHaveLength(1);
    expect(data.optionSheets?.[0]).toMatchObject({ name: 'Sheet A', sheet_json: { as_of_date: '2026-11-12' } });
  });
});

describe('backup import', () => {
  it('is additive: existing trades stay, nothing is duplicated, a second import creates nothing', async () => {
    workspace();
    const data = await buildBackup();
    const first = await importBackup(data);
    expect(reportTotals(first).created).toBe(0);
    expect(db.state.swaps).toHaveLength(1);
    expect(db.state.curves).toHaveLength(2);
    expect(first.sections.curves.present).toBe(2);
    expect(first.sections.swaps.present).toBe(1);
  });

  it('restores into an empty workspace with every reference rewritten to the new ids', async () => {
    workspace();
    const data = JSON.parse(JSON.stringify(await buildBackup())) as ExportData;
    db.reset();
    db.state.swaps.push({ id: 'keep', name: 'Unrelated swap', request: { rate: 0.01 } });

    const report = await importBackup(data);
    expect(report.problems).toEqual([]);
    const disc = db.state.curves.find(c => c.name === 'USD disc');
    const fwd = db.state.curves.find(c => c.name === 'USD fwd');
    expect(fwd.discount_curve_id).toBe(disc.id);
    expect(db.state.curveSets[0].curve_refs[0].curve_id).toBe(fwd.id);
    // The existing swap is kept and the backup's swap is added with its curve ref rewritten.
    expect(db.state.swaps.map(s => s.name)).toEqual(['Unrelated swap', 'My swap']);
    expect(db.state.swaps[1].request).toEqual({ curve_id: disc.id, rate: 0.03 });
    // Bonds are new entries with no link to the old database.
    expect(db.state.fixed[0].id).not.toBe('b1');
    expect(db.state.fixed[0].discountCurveId).toBe(disc.id);
    expect(db.state.fixed[0].appId).toBeUndefined();
    // Option sheet created on the restored curve.
    expect(db.state.sheets[0]).toMatchObject({ name: 'Sheet A', discount_curve_id: disc.id });
    expect(report.sections.optionSheets.created).toBe(1);
  });

  it('reports what could not be created and goes on', async () => {
    workspace();
    const data = JSON.parse(JSON.stringify(await buildBackup())) as ExportData;
    db.reset();
    db.state.failCurveNamed = 'USD disc';
    const report = await importBackup(data);
    expect(report.sections.curves).toMatchObject({ created: 1, failed: 1 });
    expect(report.problems[0]).toMatch(/curves: “USD disc”: bad curve/);
    expect(report.sections.curveSets.created).toBe(1);
  });

  it('ignores the market data of older backup files', async () => {
    const report = await importBackup({ version: '1.0', exportedAt: 'x', curves: [], fixedBonds: [], floatingBonds: [], quoteBook: [{ id: 'q' }], quotes: [{}] });
    expect(reportTotals(report)).toEqual({ created: 0, present: 0, failed: 0 });
  });
});

describe('backup of commodities', () => {
  it('exports the three tables and restores them by name with every reference rewritten', async () => {
    const disc = 'aaaaaaaa-0000-4000-8000-000000000001';
    db.state.curves.push({ id: disc, name: 'USD disc', points: [] });
    db.state.ccurves.push({
      id: 'cc-old',
      name: 'Crude',
      currency: 'USD',
      contract: { id: 'C', months: [{ month: '2027-01', last_trade_date: '2026-12-21', quote_id: 'USD.COMMOD.C.FUT.2027-01.PRICE' }] },
      average_quotes: [{ price: 1, discount_curve_id: disc }, { quote_id: 'USD.COMMOD.C.AVG.2027Q1.PRICE', periods: {} }],
    });
    db.state.spots.push({ id: 'sp-old', name: 'Spot', currency: 'USD', points: [] });
    db.state.cswaps.push({
      id: 'sw-old',
      name: 'Swap',
      leg1: { price: { commodity_curve_id: 'cc-old' }, discount_curve_id: disc },
      leg2: { price: { spot_price_id: 'sp-old' }, discount_curve_id: disc },
    });
    const data = await buildBackup();
    expect(data.commodityCurves).toHaveLength(1);
    expect(data.commodityCurves?.[0]).not.toHaveProperty('created_at');
    expect(data.commoditySwaps?.[0]).toMatchObject({ id: 'sw-old', name: 'Swap' });

    db.reset();
    const report = await importBackup(data);
    expect(report.sections.commodityCurves.created).toBe(1);
    expect(report.sections.spotPrices.created).toBe(1);
    expect(report.sections.commoditySwaps.created).toBe(1);
    const newDisc = db.state.curves[0].id;
    const curve = db.state.ccurves[0];
    const swap = db.state.cswaps[0];
    expect(curve.average_quotes[0].discount_curve_id).toBe(newDisc);
    // Linked prices keep their series id through export and import.
    expect(data.commodityCurves?.[0]).toMatchObject({ contract: { months: [{ quote_id: 'USD.COMMOD.C.FUT.2027-01.PRICE' }] } });
    expect(curve.contract.months[0].quote_id).toBe('USD.COMMOD.C.FUT.2027-01.PRICE');
    expect(curve.average_quotes[1].quote_id).toBe('USD.COMMOD.C.AVG.2027Q1.PRICE');
    expect(swap.leg1.price.commodity_curve_id).toBe(curve.id);
    expect(swap.leg2.price.spot_price_id).toBe(db.state.spots[0].id);
    expect(swap.leg1.discount_curve_id).toBe(newDisc);

    const again = await importBackup(data);
    expect(again.sections.commoditySwaps).toMatchObject({ created: 0, present: 1 });
  });
});

describe('remapIds', () => {
  it('rewrites exact id strings anywhere in a value', () => {
    const map = new Map([['old', 'new']]);
    expect(remapIds({ a: 'old', b: ['old', 'other'], c: { d: 'old' }, e: 'older' }, map)).toEqual({ a: 'new', b: ['new', 'other'], c: { d: 'new' }, e: 'older' });
  });
});
