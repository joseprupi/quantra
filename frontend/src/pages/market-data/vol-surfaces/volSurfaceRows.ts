// Saved vol surfaces as the API stores them (`/v1/vol-surfaces`): every kind,
// swaption and equity, the portal editor's shapes and the engine's shapes
// (SVI / eSSVI slices, calibrated grids). This module only reads and
// describes rows; the Vol surfaces list and detail pages build on it.
import { volSurfaces as volSurfacesApi } from '../../../lib/api/crud';
import { orchestratorGet } from '../../../lib/api/orchestrator';
import { unwrapResult } from '../../../lib/api/apiError';
import { isEngineEquitySurfaceRow } from '../../../lib/storage/engineEquitySurface';
import { tradeHref } from '../../../lib/portfolio/products';
import type { ProductKind } from '../../../lib/api/portfolio';

export const VOL_SURFACES_PATH = '/v1/vol-surfaces';

/** One `app.vol_surfaces` row (the API response). */
export interface VolSurfaceRow {
  id: string;
  name: string;
  kind: string;
  payload: Record<string, unknown>;
  version?: number;
  created_at?: string;
  updated_at?: string;
  deleted_at?: string | null;
}

export type SurfaceFamily = 'swaption' | 'equity' | 'other';

/** What a row holds, decided from the kind, the base shape and the engine markers. */
export type SurfaceType =
  | 'SwaptionConstant'
  | 'SwaptionAtmMatrix'
  | 'SwaptionSmileCube'
  | 'SwaptionSabrParams'
  | 'SwaptionSabrCalibrate'
  | 'EquityConstant'
  | 'EquityFromPrices'
  | 'EquityGrid'
  | 'EquitySvi'
  | 'EquitySsvi'
  | 'Optionlet'
  | 'Unknown';

const TYPE_LABEL: Record<SurfaceType, string> = {
  SwaptionConstant: 'Swaption · constant',
  SwaptionAtmMatrix: 'Swaption · ATM matrix',
  SwaptionSmileCube: 'Swaption · smile cube',
  SwaptionSabrParams: 'Swaption · SABR parameters',
  SwaptionSabrCalibrate: 'Swaption · SABR from smiles',
  EquityConstant: 'Equity · constant',
  EquityFromPrices: 'Equity · from option prices',
  EquityGrid: 'Equity · calibrated grid',
  EquitySvi: 'Equity · SVI',
  EquitySsvi: 'Equity · eSSVI',
  Optionlet: 'Cap/floor · optionlet',
  Unknown: 'Other',
};

export const SURFACE_TYPE_OPTIONS: Array<{ value: SurfaceType; label: string }> = (
  Object.keys(TYPE_LABEL) as SurfaceType[]
).filter(t => t !== 'Unknown' && t !== 'Optionlet').map(value => ({ value, label: TYPE_LABEL[value] }));

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

export function baseOf(row: Pick<VolSurfaceRow, 'payload'>): Record<string, unknown> {
  return obj(row.payload?.base);
}

export function provenanceOf(row: Pick<VolSurfaceRow, 'payload'>): Record<string, unknown> | undefined {
  const p = row.payload?.provenance;
  return p && typeof p === 'object' ? (p as Record<string, unknown>) : undefined;
}

/** Engine-shaped equity surfaces (calibrated from option quotes): read-only here. */
export function isEngineShaped(row: Pick<VolSurfaceRow, 'kind' | 'payload'>): boolean {
  return isEngineEquitySurfaceRow(row);
}

export function surfaceType(row: Pick<VolSurfaceRow, 'kind' | 'payload'>): SurfaceType {
  const shape = str(baseOf(row).shape) ?? 'Constant';
  switch (row.kind) {
    case 'SwaptionVolSpec':
      return (
        ({
          Constant: 'SwaptionConstant',
          AtmMatrix2D: 'SwaptionAtmMatrix',
          SmileCube3D: 'SwaptionSmileCube',
          SabrParams: 'SwaptionSabrParams',
          SabrCalibrate: 'SwaptionSabrCalibrate',
        }) as Record<string, SurfaceType>
      )[shape] ?? 'Unknown';
    case 'SviVolSpec':
      return 'EquitySvi';
    case 'SsviVolSpec':
      return 'EquitySsvi';
    case 'OptionletVolSpec':
      return 'Optionlet';
    case 'BlackVolSpec':
      if (isEngineEquitySurfaceRow(row)) return 'EquityGrid';
      if (shape === 'SurfaceFromPrices') return 'EquityFromPrices';
      return shape === 'Constant' ? 'EquityConstant' : 'EquityGrid';
    default:
      return 'Unknown';
  }
}

export function surfaceTypeLabel(row: Pick<VolSurfaceRow, 'kind' | 'payload'>): string {
  return TYPE_LABEL[surfaceType(row)];
}

export function surfaceFamily(row: Pick<VolSurfaceRow, 'kind' | 'payload'>): SurfaceFamily {
  const t = surfaceType(row);
  if (t.startsWith('Swaption')) return 'swaption';
  if (t.startsWith('Equity')) return 'equity';
  return 'other';
}

/** Kinds this page edits in place (one number and its conventions). */
export function isSimpleEditable(row: Pick<VolSurfaceRow, 'kind' | 'payload'>): boolean {
  const t = surfaceType(row);
  return t === 'SwaptionConstant' || t === 'EquityConstant';
}

/** Reference (as-of) date: the base's reference date, else the calibration's as-of. */
export function referenceDate(row: Pick<VolSurfaceRow, 'payload'>): string | undefined {
  return str(baseOf(row).reference_date) ?? str(provenanceOf(row)?.as_of_date);
}

/**
 * Underlying / swap index / currency, as far as the row says it (nothing is
 * inferred): the calibration's underlying for equity fits, a swap index or a
 * currency when the payload carries one.
 */
export function underlyingOf(row: Pick<VolSurfaceRow, 'payload'>): string | undefined {
  const p = row.payload ?? {};
  const prov = provenanceOf(row);
  return (
    str(prov?.underlying_id) ??
    str(p.underlying_id) ??
    str(p.swap_index_id) ??
    str(p.swap_index) ??
    str(p.currency) ??
    str(obj(p.base).currency)
  );
}

/** Business id the vol workbench (swaption area) opens a surface by. */
export function workbenchLocalId(row: Pick<VolSurfaceRow, 'name' | 'payload'>): string {
  return str(row.payload?.local_id) ?? row.name;
}

/**
 * Where "Open in workbench" goes: the swaption area's editor for the portal's
 * own shapes (`?surface=<business id>`), the equity area with the surface
 * preselected in Validate for engine-shaped equity fits
 * (`?area=equity&vol_surface=<row id>`).
 */
export function workbenchHref(row: VolSurfaceRow): string {
  if (isEngineShaped(row)) return `/vol-workbench?area=equity&vol_surface=${encodeURIComponent(row.id)}`;
  return `/vol-workbench?surface=${encodeURIComponent(workbenchLocalId(row))}`;
}

/** The option sheet (equity sheet or swaption cube) a surface was fitted on, when its provenance records it. */
export function inputSheetId(row: VolSurfaceRow): string | undefined {
  const prov = (row.payload as { provenance?: { input_sheet_id?: unknown } } | undefined)?.provenance;
  return typeof prov?.input_sheet_id === 'string' && prov.input_sheet_id ? prov.input_sheet_id : undefined;
}

/**
 * Validate deep link: the workbench's Validate step with the surface
 * preselected and, when the surface remembers its input, that sheet / cube
 * loaded. Equity fits always (pick the sheet when it is not recorded);
 * swaption surfaces when they record the cube they were fitted on.
 */
export function validateHref(row: VolSurfaceRow): string | undefined {
  const sheet = inputSheetId(row);
  const sheetParam = sheet ? `&sheet=${encodeURIComponent(sheet)}` : '';
  if (isEngineShaped(row)) return `/vol-workbench?area=equity&vol_surface=${encodeURIComponent(row.id)}${sheetParam}&step=validate`;
  if (row.kind === 'SwaptionVolSpec' && sheet) return `/vol-workbench?vol_surface=${encodeURIComponent(row.id)}&step=validate`;
  return undefined;
}

export function volSurfacePageHref(id: string): string {
  return `/vol-surfaces/${encodeURIComponent(id)}`;
}

/** Every live row (all pages). */
export async function listVolSurfaceRows(): Promise<VolSurfaceRow[]> {
  const out: VolSurfaceRow[] = [];
  for (let offset = 0; offset < 10_000; offset += 200) {
    const page = unwrapResult(await volSurfacesApi.list({ limit: 200, offset })) as unknown as {
      items?: VolSurfaceRow[];
      page?: { has_more?: boolean };
    };
    out.push(...(page.items ?? []).map(r => ({ ...r, payload: obj(r.payload) })));
    if (!page.page?.has_more) break;
  }
  return out;
}

/** One row; null when it does not exist (or was deleted). */
export async function getVolSurfaceRow(id: string): Promise<VolSurfaceRow | null> {
  const res = await volSurfacesApi.get(id);
  if (!res.ok && res.httpStatus === 404) return null;
  const row = unwrapResult(res) as unknown as VolSurfaceRow;
  return { ...row, payload: obj(row.payload) };
}

export interface SurfaceDependent {
  entity: string;
  id: string;
  name: string;
  label: string;
  href?: string;
}

const ENTITY_LABEL: Record<string, string> = {
  swaption: 'Swaption',
  equity_option: 'Equity option',
  swaption_model: 'Swaption model',
  curve_set: 'Curve set',
  market_snapshot: 'Market snapshot',
  snapshot: 'Snapshot',
  position: 'Position',
};

const ENTITY_PRODUCT: Record<string, ProductKind> = {
  swaption: 'swaptions',
  equity_option: 'equity_options',
};

/** At most this many dependents come back from the API. */
export const DEPENDENTS_LIMIT = 50;

/** What references a surface by its row id (`GET /v1/vol-surfaces/{id}/dependents`). */
export async function surfaceDependents(id: string): Promise<SurfaceDependent[]> {
  const res = unwrapResult(
    await orchestratorGet<{ items: Array<{ entity: string; id: string; name: string }> }>(
      `${VOL_SURFACES_PATH}/${encodeURIComponent(id)}/dependents`,
      { quiet: true },
    ),
  );
  return (res.items ?? []).map(d => {
    const product = ENTITY_PRODUCT[d.entity];
    const href = product
      ? tradeHref(product, d.id)
      : d.entity === 'swaption_model'
        ? `/models/swaption/${encodeURIComponent(d.id)}`
        : d.entity === 'market_snapshot'
          ? `/market-data/snapshots/${encodeURIComponent(d.id)}`
          : undefined;
    return { entity: d.entity, id: d.id, name: d.name, label: ENTITY_LABEL[d.entity] ?? d.entity.replace(/_/g, ' '), href };
  });
}

/** Dependents as "Swaption “X”" lines (delete dialog). Empty when the lookup fails. */
export async function surfaceDependentNames(id: string | undefined): Promise<string[]> {
  if (!id) return [];
  try {
    return (await surfaceDependents(id)).map(d => `${d.label} “${d.name}”`);
  } catch {
    return [];
  }
}
