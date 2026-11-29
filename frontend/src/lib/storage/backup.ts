// Backup export and import of everything a user saved on the server.
//
// Export: every entity type, read fresh from the server (not from caches
// loaded when the page opened): indices, curves, curve sets, credit curves,
// vol surfaces, swaption models, option sheets (with their quotes), the seven
// product types. Market-data series and their values are not part of a
// backup; they come from the feeds and the market-data import screen.
//
// Import is ADDITIVE: nothing is deleted or overwritten. Each entity is
// matched against what exists by its key (index / credit curve / vol surface /
// model id, curve / curve set / option sheet / product name):
//   - present already: kept as it is, counted as "already present", and the
//     backup's references to it point at the existing entity;
//   - absent: created.
// Importing the same file twice therefore creates nothing the second time.
// Curves and credit curves get new server ids, so every reference to them in
// what follows (curve deps, curve sets, option sheets, bonds and every product
// request) is rewritten to the new ids. Product links to the exporting
// database's saved rows (appId / appGraph) are dropped: restored trades price
// inline until their next save.
import { getSavedCurves, refreshCurves, saveCurve, generateId as generateCurveId } from './curves';
import { getSavedCurveSets, refreshCurveSets, saveCurveSet, generateCurveSetId } from './curveSets';
import { fixedBondStore, floatingBondStore, generateId as generateBondId, SavedFixedRateBond, SavedFloatingRateBond } from './bonds';
import { indexStore, refreshIndices } from './indices';
import { IrSwapRequest, StoredSwap, saveIrSwap } from './swaps';
import { InflationSwapRequest, StoredInflationSwap, saveInflationSwap } from './inflationSwaps';
import { SwaptionRequest, StoredSwaption, saveSwaption } from './swaptions';
import { getSwaptionModels, refreshSwaptionModels, saveSwaptionModel, SwaptionModelRecord } from './swaptionModels';
import { CdsRequest, StoredCds, saveCds } from './cds';
import { VolSurfaceSpec, getVolSurfaces, refreshVolSurfaces, saveVolSurface } from './volSurfaces';
import { CreditCurveSpec, getCreditCurves, refreshCreditCurves, saveCreditCurve } from './creditCurves';
import { EquityOptionRequest, StoredEquityOption, saveEquityOption } from './equityOptions';
import {
  createOptionSheet,
  getOptionSheetBody,
  listAllOptionSheets,
  type OptionSheetCreateBody,
  type OptionSheetSummary,
} from '../api/optionSheets';
import { describeApiError, toApiError, unwrapResult } from '../api/apiError';
import * as crud from '../api/crud';
import type { SaveOptions } from './wrappedStore';

export const BACKUP_FORMAT_VERSION = '2';

/** One option sheet in a backup: the summary plus its quotes. */
export interface BackupOptionSheet {
  name: string;
  kind: string;
  underlying_id?: string;
  currency?: string;
  provenance?: unknown;
  filter?: unknown;
  discount_curve_id?: string | null;
  dividend_curve_id?: string | null;
  /** `{as_of_date, spot, sheet}` as the engine reads it (equity sheets). */
  sheet_json?: { as_of_date: string; spot: unknown; sheet: unknown };
  /** A swaption quote cube (kind `swaption_cube`). */
  cube?: unknown;
}

/** Commodity entities in a backup: the entity body plus the exporting id (references are rewritten on import). */
export type BackupCommodityEntity = Record<string, unknown> & { id: string; name: string };

export interface ExportData {
  version: string;
  exportedAt: string;
  indices?: any[];
  curves: any[];
  curveSets?: any[];
  volSurfaces?: VolSurfaceSpec[];
  creditCurves?: CreditCurveSpec[];
  optionSheets?: BackupOptionSheet[];
  fixedBonds: SavedFixedRateBond[];
  floatingBonds: SavedFloatingRateBond[];
  // Products: wrapped entries (with names) or, in older files, bare requests.
  swaps?: Array<IrSwapRequest | StoredSwap>;
  inflationSwaps?: Array<InflationSwapRequest | StoredInflationSwap>;
  swaptions?: Array<SwaptionRequest | StoredSwaption>;
  swaptionModels?: SwaptionModelRecord[];
  cds?: Array<CdsRequest | StoredCds>;
  equityOptions?: Array<EquityOptionRequest | StoredEquityOption>;
  commodityCurves?: BackupCommodityEntity[];
  spotPrices?: BackupCommodityEntity[];
  commoditySwaps?: BackupCommodityEntity[];
  /** Older files: ignored on import (market data is not part of a backup). */
  quotes?: unknown[];
  quoteBook?: unknown[];
}

export const BACKUP_SECTIONS = [
  'indices',
  'curves',
  'creditCurves',
  'curveSets',
  'volSurfaces',
  'swaptionModels',
  'optionSheets',
  'fixedBonds',
  'floatingBonds',
  'swaps',
  'inflationSwaps',
  'swaptions',
  'cds',
  'equityOptions',
  'commodityCurves',
  'spotPrices',
  'commoditySwaps',
] as const;
export type BackupSection = (typeof BACKUP_SECTIONS)[number];

export const SECTION_LABEL: Record<BackupSection, string> = {
  indices: 'indices',
  curves: 'curves',
  creditCurves: 'credit curves',
  curveSets: 'curve sets',
  volSurfaces: 'vol surfaces',
  swaptionModels: 'swaption models',
  optionSheets: 'option sheets',
  fixedBonds: 'fixed-rate bonds',
  floatingBonds: 'floating-rate bonds',
  swaps: 'swaps',
  inflationSwaps: 'inflation swaps',
  swaptions: 'swaptions',
  cds: 'CDS',
  equityOptions: 'equity options',
  commodityCurves: 'commodity curves',
  spotPrices: 'spot prices',
  commoditySwaps: 'commodity swaps',
};

export interface SectionResult {
  created: number;
  /** Already in this workspace (same key): kept as it is. */
  present: number;
  failed: number;
}

export interface ImportReport {
  sections: Record<BackupSection, SectionResult>;
  /** One line per entity that could not be created, with the reason. */
  problems: string[];
}

function emptyReport(): ImportReport {
  const sections = {} as Record<BackupSection, SectionResult>;
  for (const s of BACKUP_SECTIONS) sections[s] = { created: 0, present: 0, failed: 0 };
  return { sections, problems: [] };
}

/** Totals of an import, for the summary line. */
export function reportTotals(report: ImportReport): SectionResult {
  return BACKUP_SECTIONS.reduce(
    (acc, s) => ({
      created: acc.created + report.sections[s].created,
      present: acc.present + report.sections[s].present,
      failed: acc.failed + report.sections[s].failed,
    }),
    { created: 0, present: 0, failed: 0 },
  );
}

/** Drop links to the exporting database's saved rows. */
function withoutServerLinks<T>(item: T): T {
  if (!item || typeof item !== 'object') return item;
  const { appId: _appId, appGraph: _appGraph, ...rest } = item as Record<string, unknown>;
  void _appId;
  void _appGraph;
  return rest as T;
}

/**
 * Replace every string equal to an old id by its new id, anywhere in a value.
 * Ids are UUIDs, so an exact string match is a reference.
 */
export function remapIds<T>(value: T, idMap: Map<string, string>): T {
  if (idMap.size === 0) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return idMap.get(v) ?? v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v as Record<string, unknown>)) out[k] = walk(item);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** Order curves so a curve comes after the curve its `discount_curve_id` names. */
function dependencyOrder(curves: any[]): any[] {
  const byId = new Map(curves.filter(c => c?.id).map(c => [c.id, c]));
  const out: any[] = [];
  const seen = new Set<string>();
  const visit = (curve: any, depth: number) => {
    if (!curve?.id || seen.has(curve.id) || depth > curves.length) return;
    const dep = curve.discount_curve_id ? byId.get(curve.discount_curve_id) : undefined;
    if (dep && dep.id !== curve.id) visit(dep, depth + 1);
    if (seen.has(curve.id)) return;
    seen.add(curve.id);
    out.push(curve);
  };
  for (const curve of curves) visit(curve, 0);
  return out;
}

const norm = (name: unknown) => (typeof name === 'string' ? name.trim().toLowerCase() : '');

type TradeRow = { id: string; name: string; created_at?: string; updated_at?: string; request?: Record<string, any> | null };

/** Progress of a backup: rows read so far per table (`total` when the server counts). */
export type BackupProgress = (p: { table: string; done: number; total: number | null }) => void;

/** Every listed trade row of a product table, read from the server page by page (not a page-load cache). */
async function tradeRows(client: unknown, onProgress?: BackupProgress): Promise<TradeRow[]> {
  const rows: TradeRow[] = [];
  const c = client as crud.NamedCrudClient<unknown, unknown, unknown, unknown>;
  for (let offset = 0; ; offset += 200) {
    const page = unwrapResult(await c.list({ limit: 200, offset })) as { items: TradeRow[]; page?: { has_more?: boolean; total?: unknown } };
    rows.push(...page.items);
    onProgress?.({ table: c.basePath ?? 'trades', done: rows.length, total: typeof page.page?.total === 'number' ? page.page.total : null });
    if (!page.page?.has_more) break;
  }
  // The table also holds each trade's pricing rows; the listed trade carries the marker.
  return rows.filter(r => r.request && r.request.__wrapper__ === true);
}

/** Swaps, swaptions, inflation swaps, CDS, equity options: `{id, name, request}` entries. */
async function freshEntries<R>(client: unknown, onProgress?: BackupProgress): Promise<Array<{ id: string; name?: string; createdAt: string; updatedAt: string; request: R }>> {
  return (await tradeRows(client, onProgress)).map(row => {
    const p = row.request as Record<string, any>;
    return {
      id: p.local_id ?? row.name,
      ...(p.name ? { name: p.name as string } : {}),
      createdAt: p.createdAt ?? row.created_at ?? '',
      updatedAt: p.updatedAt ?? row.updated_at ?? '',
      request: p.request as R,
    };
  });
}

/** Bonds: the saved bond object itself. */
async function freshBonds<B>(client: unknown, onProgress?: BackupProgress): Promise<B[]> {
  return (await tradeRows(client, onProgress)).map(row => {
    const { __wrapper__: _w, local_id: localId, ...rest } = row.request as Record<string, any>;
    void _w;
    return { ...rest, id: localId ?? row.name } as B;
  });
}

const COMMODITY_SERVER_KEYS = ['created_at', 'updated_at', 'deleted_at', 'version'];

/** Every row of a commodity table (fresh), without the server-managed keys. */
async function commodityRows(client: unknown): Promise<BackupCommodityEntity[]> {
  const c = client as crud.NamedCrudClient<unknown, unknown, unknown, unknown>;
  const rows: BackupCommodityEntity[] = [];
  for (let offset = 0; ; offset += 200) {
    const page = unwrapResult(await c.list({ limit: 200, offset })) as { items: BackupCommodityEntity[]; page?: { has_more?: boolean } };
    for (const row of page.items) {
      const copy: Record<string, unknown> = { ...row };
      for (const k of COMMODITY_SERVER_KEYS) delete copy[k];
      rows.push(copy as BackupCommodityEntity);
    }
    if (!page.page?.has_more) break;
  }
  return rows;
}

async function exportOptionSheets(): Promise<BackupOptionSheet[]> {
  const sheets: OptionSheetSummary[] = unwrapResult(await listAllOptionSheets());
  const out: BackupOptionSheet[] = [];
  for (const s of sheets) {
    // Copies of a licensed table are internal-use data: never exported.
    if (s.kind === 'licensed_copy') continue;
    const body = unwrapResult(await getOptionSheetBody(s.id));
    if (s.kind === 'swaption_cube') {
      out.push({
        name: s.name,
        kind: s.kind,
        underlying_id: s.underlying_id,
        currency: (s as { currency?: string }).currency,
        provenance: s.provenance,
        discount_curve_id: (s as { discount_curve_id?: string | null }).discount_curve_id ?? null,
        cube: (body as unknown as { cube?: unknown }).cube,
      });
      continue;
    }
    out.push({
      name: s.name,
      kind: s.kind,
      underlying_id: s.underlying_id,
      currency: (s as { currency?: string }).currency,
      provenance: s.provenance,
      filter: s.filter,
      discount_curve_id: (s as { discount_curve_id?: string | null }).discount_curve_id ?? null,
      dividend_curve_id: (s as { dividend_curve_id?: string | null }).dividend_curve_id ?? null,
      sheet_json: { as_of_date: body.as_of_date, spot: body.spot, sheet: body.sheet },
    });
  }
  return out;
}

/** Assemble a backup of everything the user saved, read fresh from the server. */
export async function buildBackup(onProgress?: BackupProgress): Promise<ExportData> {
  await Promise.all([
    refreshCurves(),
    refreshCurveSets(),
    refreshIndices(),
    refreshCreditCurves(),
    refreshVolSurfaces(),
    refreshSwaptionModels(),
  ]);
  const [indices, fixedBonds, floatingBonds, swaps, inflationSwaps, swaptions, cds, equityOptions, optionSheets, commodityCurves, spotPrices, commoditySwaps] =
    await Promise.all([
      indexStore.getAll(),
      freshBonds<SavedFixedRateBond>(crud.bondsFixed, onProgress),
      freshBonds<SavedFloatingRateBond>(crud.bondsFloating, onProgress),
      freshEntries<IrSwapRequest>(crud.swapsIr, onProgress),
      freshEntries<InflationSwapRequest>(crud.swapsInflation, onProgress),
      freshEntries<SwaptionRequest>(crud.swaptions, onProgress),
      freshEntries<CdsRequest>(crud.cds, onProgress),
      freshEntries<EquityOptionRequest>(crud.equityOptions, onProgress),
      exportOptionSheets(),
      commodityRows(crud.commodityCurves),
      commodityRows(crud.commoditySpotPrices),
      commodityRows(crud.commoditySwaps),
    ]);
  return {
    version: BACKUP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    indices,
    curves: getSavedCurves(),
    curveSets: getSavedCurveSets(),
    volSurfaces: getVolSurfaces(),
    creditCurves: getCreditCurves(),
    swaptionModels: getSwaptionModels(),
    optionSheets,
    fixedBonds,
    floatingBonds,
    swaps,
    inflationSwaps,
    swaptions,
    cds,
    equityOptions,
    commodityCurves,
    spotPrices,
    commoditySwaps,
  };
}

/** Wrapped product entry or bare request → { name?, request }. */
function asEntry<R>(item: R | { request: R; name?: string }): { name?: string; request: R } {
  if (item && typeof item === 'object' && 'request' in (item as object)) {
    const e = item as { request: R; name?: string };
    return { name: e.name, request: e.request };
  }
  return { request: item as R };
}

/**
 * Restore a backup into this workspace, adding what is missing. Never
 * deletes or overwrites. Returns per-section counts and one line per failure.
 */
export async function importBackup(data: ExportData): Promise<ImportReport> {
  const report = emptyReport();
  const fail = (section: BackupSection, label: string, err: unknown, thing: string) => {
    report.sections[section].failed++;
    report.problems.push(`${SECTION_LABEL[section]}: “${label}”: ${describeApiError(err, thing).message}`);
  };

  // Fresh view of what exists, so matching is not done against stale caches.
  await Promise.all([
    refreshCurves(),
    refreshCurveSets(),
    refreshIndices(),
    refreshCreditCurves(),
    refreshVolSurfaces(),
    refreshSwaptionModels(),
  ]);

  // Indices: by business id.
  const existingIndexIds = new Set((await indexStore.getAll()).map(i => i.id));
  for (const idx of Array.isArray(data.indices) ? data.indices : []) {
    if (!idx?.id) continue;
    if (existingIndexIds.has(idx.id)) {
      report.sections.indices.present++;
      continue;
    }
    try {
      await indexStore.save(idx);
      existingIndexIds.add(idx.id);
      report.sections.indices.created++;
    } catch (err) {
      fail('indices', idx.id, err, 'index');
    }
  }

  // Curves: by name; old id → existing or new id.
  const idMap = new Map<string, string>();
  const curvesByName = new Map(getSavedCurves().map(c => [norm(c.name), c.id]));
  const backupCurves = (Array.isArray(data.curves) ? data.curves : []).filter((c: any) => c?.id && c?.points);
  const restoreCurve = async (curve: any): Promise<string | undefined> => {
    if (!curve?.id) return undefined;
    const known = idMap.get(curve.id);
    if (known) return known;
    const existing = curvesByName.get(norm(curve.name));
    if (existing) {
      idMap.set(curve.id, existing);
      report.sections.curves.present++;
      return existing;
    }
    try {
      const saved = await saveCurve(remapIds({ ...curve, id: generateCurveId() }, idMap));
      idMap.set(curve.id, saved.id);
      curvesByName.set(norm(saved.name), saved.id);
      report.sections.curves.created++;
      return saved.id;
    } catch (err) {
      fail('curves', curve.name ?? curve.id, err, 'curve');
      return undefined;
    }
  };
  for (const curve of dependencyOrder(backupCurves)) await restoreCurve(curve);

  // Credit curves: by business id.
  const existingCredit = new Set(getCreditCurves().map(c => c.id));
  for (const credit of Array.isArray(data.creditCurves) ? data.creditCurves : []) {
    if (!credit?.id) continue;
    if (existingCredit.has(credit.id)) {
      report.sections.creditCurves.present++;
      continue;
    }
    try {
      await saveCreditCurve(credit);
      existingCredit.add(credit.id);
      report.sections.creditCurves.created++;
    } catch (err) {
      fail('creditCurves', credit.name ?? credit.id, err, 'credit curve');
    }
  }

  // Curve sets: by name; curve refs rewritten; legacy sets embedding whole
  // curves get those curves restored and referenced.
  const setNames = new Set(getSavedCurveSets().map(cs => norm(cs.name)));
  for (const cs of Array.isArray(data.curveSets) ? data.curveSets : []) {
    if (!cs?.id) continue;
    if (setNames.has(norm(cs.name))) {
      report.sections.curveSets.present++;
      continue;
    }
    const refs: any[] = Array.isArray(cs.curve_refs)
      ? cs.curve_refs.filter((ref: any) => ref?.curve_id).map((ref: any) => ({ ...ref, curve_id: idMap.get(ref.curve_id) ?? ref.curve_id }))
      : [];
    if (refs.length === 0 && Array.isArray(cs.curves)) {
      for (const embedded of cs.curves) {
        const newId = await restoreCurve(embedded);
        if (newId) refs.push({ id: `csref_${embedded.id}`, curve_id: newId, role: embedded.role || 'discount' });
      }
    }
    const { curves: _legacyCurves, ...rest } = cs;
    void _legacyCurves;
    try {
      await saveCurveSet({
        ...rest,
        id: generateCurveSetId(),
        curve_refs: refs,
        credit_curve_ids: Array.isArray(cs.credit_curve_ids) ? cs.credit_curve_ids : [],
        quote_ids: Array.isArray(cs.quote_ids) ? cs.quote_ids : [],
      });
      setNames.add(norm(cs.name));
      report.sections.curveSets.created++;
    } catch (err) {
      fail('curveSets', cs.name ?? cs.id, err, 'curve set');
    }
  }

  // Vol surfaces and swaption models: by business id.
  const surfaceIds = new Set(getVolSurfaces().map(s => s.id));
  for (const surface of Array.isArray(data.volSurfaces) ? data.volSurfaces : []) {
    if (!surface?.id) continue;
    if (surfaceIds.has(surface.id)) {
      report.sections.volSurfaces.present++;
      continue;
    }
    try {
      await saveVolSurface(remapIds(surface, idMap));
      surfaceIds.add(surface.id);
      report.sections.volSurfaces.created++;
    } catch (err) {
      fail('volSurfaces', surface.id, err, 'vol surface');
    }
  }
  const modelIds = new Set(getSwaptionModels().map(m => m.id));
  for (const model of Array.isArray(data.swaptionModels) ? data.swaptionModels : []) {
    if (!model?.id) continue;
    if (modelIds.has(model.id)) {
      report.sections.swaptionModels.present++;
      continue;
    }
    try {
      await saveSwaptionModel(remapIds(model, idMap));
      modelIds.add(model.id);
      report.sections.swaptionModels.created++;
    } catch (err) {
      fail('swaptionModels', model.id, err, 'swaption model');
    }
  }

  // Option sheets: by name, with their curve refs rewritten.
  if (Array.isArray(data.optionSheets) && data.optionSheets.length > 0) {
    let sheetNames = new Set<string>();
    try {
      sheetNames = new Set(unwrapResult(await listAllOptionSheets()).map(s => norm(s.name)));
    } catch (err) {
      report.problems.push(`option sheets: could not list the existing sheets: ${toApiError(err).message}`);
    }
    for (const sheet of data.optionSheets) {
      if (!sheet?.name || (!sheet.sheet_json && !sheet.cube)) continue;
      if (sheetNames.has(norm(sheet.name))) {
        report.sections.optionSheets.present++;
        continue;
      }
      const body: OptionSheetCreateBody = sheet.cube ? {
        name: sheet.name,
        kind: 'swaption_cube',
        cube: sheet.cube as OptionSheetCreateBody['cube'],
        ...(sheet.currency ? { currency: sheet.currency } : {}),
        ...(sheet.provenance ? { provenance: sheet.provenance as OptionSheetCreateBody['provenance'] } : {}),
        discount_curve_id: sheet.discount_curve_id ? (idMap.get(sheet.discount_curve_id) ?? sheet.discount_curve_id) : null,
      } : {
        name: sheet.name,
        kind: sheet.kind as OptionSheetCreateBody['kind'],
        sheet_json: sheet.sheet_json,
        ...(sheet.currency ? { currency: sheet.currency } : {}),
        ...(sheet.provenance ? { provenance: sheet.provenance as OptionSheetCreateBody['provenance'] } : {}),
        ...(sheet.filter ? { filter: sheet.filter as OptionSheetCreateBody['filter'] } : {}),
        discount_curve_id: sheet.discount_curve_id ? (idMap.get(sheet.discount_curve_id) ?? sheet.discount_curve_id) : null,
        dividend_curve_id: sheet.dividend_curve_id ? (idMap.get(sheet.dividend_curve_id) ?? sheet.dividend_curve_id) : null,
      };
      try {
        unwrapResult(await createOptionSheet(body, 'imported from a backup'));
        sheetNames.add(norm(sheet.name));
        report.sections.optionSheets.created++;
      } catch (err) {
        fail('optionSheets', sheet.name, err, 'option sheet');
      }
    }
  }

  // Bonds: by name; always created as new entries (never over an existing id).
  const restoreBonds = async <B extends { id: string; name?: string; discountCurveId?: string; forecastCurveId?: string }>(
    section: 'fixedBonds' | 'floatingBonds',
    items: B[] | undefined,
    store: { save(item: B): Promise<void> },
    client: unknown,
  ) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const names = new Set((await freshBonds<B>(client)).map(b => norm(b.name)));
    for (const bond of items) {
      if (!bond?.id) continue;
      if (bond.name && names.has(norm(bond.name))) {
        report.sections[section].present++;
        continue;
      }
      try {
        await store.save(remapIds(withoutServerLinks({ ...bond, id: generateBondId() }), idMap));
        if (bond.name) names.add(norm(bond.name));
        report.sections[section].created++;
      } catch (err) {
        fail(section, bond.name ?? bond.id, err, 'bond');
      }
    }
  };
  await restoreBonds('fixedBonds', data.fixedBonds, fixedBondStore, crud.bondsFixed);
  await restoreBonds('floatingBonds', data.floatingBonds, floatingBondStore, crud.bondsFloating);

  // Wrapped products: by name (or, for unnamed entries, by identical request).
  const restoreProducts = async <R,>(
    section: 'swaps' | 'inflationSwaps' | 'swaptions' | 'cds' | 'equityOptions',
    items: Array<R | { request: R; name?: string }> | undefined,
    client: unknown,
    save: (request: R, opts?: SaveOptions) => Promise<string>,
  ) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const existing = await freshEntries<R>(client);
    const names = new Set(existing.map(e => norm(e.name)).filter(Boolean));
    const requests = new Set(existing.map(e => JSON.stringify(e.request)));
    for (const item of items) {
      const entry = asEntry<R>(item as R | { request: R; name?: string });
      if (!entry.request) continue;
      const request = remapIds(withoutServerLinks(entry.request), idMap);
      const duplicate = entry.name ? names.has(norm(entry.name)) : requests.has(JSON.stringify(request));
      if (duplicate) {
        report.sections[section].present++;
        continue;
      }
      try {
        await save(request, entry.name ? { name: entry.name } : undefined);
        if (entry.name) names.add(norm(entry.name));
        requests.add(JSON.stringify(request));
        report.sections[section].created++;
      } catch (err) {
        fail(section, entry.name ?? `#${report.sections[section].created + report.sections[section].failed + 1}`, err, 'trade');
      }
    }
  };
  await restoreProducts('swaps', data.swaps, crud.swapsIr, saveIrSwap);
  await restoreProducts('inflationSwaps', data.inflationSwaps, crud.swapsInflation, saveInflationSwap);
  await restoreProducts('swaptions', data.swaptions, crud.swaptions, saveSwaption);
  await restoreProducts('cds', data.cds, crud.cds, saveCds);
  await restoreProducts('equityOptions', data.equityOptions, crud.equityOptions, saveEquityOption);

  // Commodities: by name. Curves and spot prices first (swaps refer to them),
  // every reference (rate curves, commodity curves, spot prices) rewritten.
  const restoreCommodity = async (section: 'commodityCurves' | 'spotPrices' | 'commoditySwaps', items: BackupCommodityEntity[] | undefined, client: unknown, thing: string) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const c = client as crud.NamedCrudClient<Record<string, unknown>, unknown, { id: string; name: string }, unknown>;
    const existing = new Map((await commodityRows(c)).map(r => [norm(r.name), r.id]));
    for (const item of items) {
      if (!item?.name) continue;
      const present = existing.get(norm(item.name));
      if (present) {
        if (item.id) idMap.set(item.id, present);
        report.sections[section].present++;
        continue;
      }
      const { id: oldId, ...body } = remapIds(item, idMap);
      try {
        const created = unwrapResult(await c.create(body as Record<string, unknown>, { changeReason: 'imported from a backup' }));
        if (item.id) idMap.set(item.id, created.id);
        void oldId;
        existing.set(norm(item.name), created.id);
        report.sections[section].created++;
      } catch (err) {
        fail(section, item.name, err, thing);
      }
    }
  };
  await restoreCommodity('commodityCurves', data.commodityCurves, crud.commodityCurves, 'commodity curve');
  await restoreCommodity('spotPrices', data.spotPrices, crud.commoditySpotPrices, 'spot price');
  await restoreCommodity('commoditySwaps', data.commoditySwaps, crud.commoditySwaps, 'commodity swap');

  return report;
}
