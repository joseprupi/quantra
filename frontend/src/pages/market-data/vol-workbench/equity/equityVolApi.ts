/**
 * Request building and calls for the equity-vol chain:
 *
 *   GET  /v1/option-sheets/{id}/sheet      a saved option sheet, shaped as the parse response
 *   GET  /v1/option-quotes/underlyings     what the licensed table holds
 *   GET  /v1/option-quotes/sheet           a sheet from the table
 *   POST /v1/option-quotes/sheet/parse     a pasted CSV / engine-JSON sheet
 *   POST /v1/calibrate-implied-forwards    forwards + implied dividend curve
 *   POST /v1/calibrate-vol-surface         grid / SVI / eSSVI surface
 *   POST /v1/validate-vol-surface          fit / arbitrage / Monte Carlo checks
 *
 * The request builders are pure (unit-tested); the engine computes everything.
 * Licensed quotes stay in memory only: nothing here writes to storage.
 */
import { orchestratorGet, orchestratorPost } from '../../../../lib/api/orchestrator';
import { curves as curvesApi, volSurfaces as volSurfacesApi } from '../../../../lib/api/crud';
import type { OrchestratorResult } from '../../../../lib/api/types';
import { isEngineEquitySurfaceRow } from '../../../../lib/storage/engineEquitySurface';
import type {
  CalibrateResponse,
  CurveCreateBody,
  EquityVolKind,
  SheetKind,
  FitMethod,
  ForwardExpiry,
  ForwardsResponse,
  MonteCarloSpec,
  QuoteFilter,
  SavedEquitySurface,
  SheetResponse,
  SurfaceSaveBody,
  TermStructureSpec,
  UnderlyingsResponse,
  ValidateResponse,
  ValidationBands,
} from './types';

/** Index definitions the discounting curve's helpers reference (engine shape, verbatim). */
export type IndexInputBody = Record<string, unknown> & { id: string };

/**
 * Where the sheet comes from: the licensed table (by reference), a parsed
 * paste (not saved yet), a saved option sheet (`/v1/option-sheets`, sent
 * inline like a paste), or a sheet edited in the Sheet lab (inline; `origin`
 * keeps the label of the sheet it was edited from).
 */
export type SheetSelection =
  | {
      kind: 'table';
      underlying: string;
      quoteDate: string;
      snapshot: 'eod' | '1545';
      root: string;
      minDaysToExpiry?: number;
      underlyingId?: string;
      /** Spot override the sheet was loaded with (absent: the rows' bid/ask mid). */
      spot?: number;
    }
  | { kind: 'pasted'; parsed: SheetResponse }
  | {
      kind: 'entity';
      id: string;
      name: string;
      /** The saved sheet's kind, as the workbench labels it. */
      sheetKind: SheetKind;
      parsed: SheetResponse;
      /** The saved curves the sheet references (`discount_curve_id` / `dividend_curve_id`). */
      discountCurveId?: string | null;
      dividendCurveId?: string | null;
      filter?: QuoteFilter | null;
    }
  | { kind: 'edited'; parsed: SheetResponse; origin: SheetKind; originName?: string };

/** The market every route resolves: sheet + spot + discounting curve (+ filter). */
export interface MarketSelection {
  sheet: SheetSelection;
  /** Spot override; absent = the table rows' bid/ask mid or the pasted spot. */
  spot?: number;
  currency: string;
  /** Saved `app.curves` row id. */
  discountingCurveId: string;
  indices?: IndexInputBody[];
  filter?: QuoteFilter;
}

/** Drop absent / non-finite filter fields so the engine applies its defaults. */
export function cleanFilter(filter?: QuoteFilter): QuoteFilter | undefined {
  if (!filter) return undefined;
  const out: QuoteFilter = {};
  for (const [k, v] of Object.entries(filter) as Array<[keyof QuoteFilter, number | undefined]>) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The common body of the three calibration / validation routes. */
export function buildMarketBody(market: MarketSelection): Record<string, unknown> {
  if (!market.discountingCurveId) throw new Error('Pick a discounting curve.');
  const body: Record<string, unknown> = {};
  if (market.sheet.kind === 'table') {
    const s = market.sheet;
    const ref: Record<string, unknown> = {
      underlying: s.underlying,
      quote_date: s.quoteDate,
      snapshot: s.snapshot,
      root: s.root,
    };
    if (s.minDaysToExpiry !== undefined && Number.isFinite(s.minDaysToExpiry)) {
      ref.min_days_to_expiry = s.minDaysToExpiry;
    }
    if (s.underlyingId) ref.underlying_id = s.underlyingId;
    body.sheet_ref = ref;
    const spot = market.spot ?? s.spot;
    if (spot !== undefined) body.spot = spot;
  } else {
    // pasted, saved and edited sheets travel inline (the parse route's shape).
    const p = market.sheet.parsed;
    body.sheet = p.sheet;
    body.as_of_date = p.as_of_date;
    body.spot = market.spot ?? p.spot.value;
  }
  body.currency = market.currency || 'USD';
  body.discounting_curve = { id: market.discountingCurveId };
  if (market.indices && market.indices.length > 0) body.indices = market.indices;
  const filter = cleanFilter(market.filter);
  if (filter) body.filter = filter;
  return body;
}

export function buildForwardsRequest(
  market: MarketSelection,
  opts: { dividendCurveId?: string } = {},
): Record<string, unknown> {
  const body = buildMarketBody(market);
  if (opts.dividendCurveId) body.dividend_curve_id = opts.dividendCurveId;
  return body;
}

export interface CalibrateOptions {
  method: FitMethod;
  /** The `expiries` of a forwards result, pasted as is (absent: fitted inside). */
  forwards?: ForwardExpiry[];
  /** Strikes as multiples of the spot; absent = engine default 0.5..1.5. */
  strikesAsMoneyness?: number[];
  volSurfaceId?: string;
  svi?: { enforce_butterfly?: boolean; enforce_calendar?: boolean; min_forward_vol?: number };
  ssvi?: { weighting?: 'Uniform' | 'Vega' | 'BidAsk'; max_abs_log_moneyness?: number };
}

function compact<T extends Record<string, unknown>>(obj: T | undefined): T | undefined {
  if (!obj) return undefined;
  const out = Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined && !(typeof v === 'number' && !Number.isFinite(v))),
  ) as T;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildCalibrateRequest(market: MarketSelection, opts: CalibrateOptions): Record<string, unknown> {
  const body = buildMarketBody(market);
  body.method = opts.method;
  if (opts.forwards && opts.forwards.length > 0) body.forwards = opts.forwards;
  if (opts.strikesAsMoneyness && opts.strikesAsMoneyness.length > 0) {
    body.output_grid = { strikes_as_moneyness: opts.strikesAsMoneyness };
  }
  if (opts.volSurfaceId) body.vol_surface_id = opts.volSurfaceId;
  if (opts.method === 'SviPerExpiry') {
    const svi = compact(opts.svi);
    if (svi) body.svi = svi;
  }
  if (opts.method === 'Ssvi') {
    const ssvi = compact(opts.ssvi);
    if (ssvi) body.ssvi = ssvi;
  }
  return body;
}

/** The surface under test: a saved row or an inline (unsaved) calibrate result. */
export type SurfaceUnderTest =
  | { kind: 'saved'; id: string; name: string }
  | { kind: 'inline'; name: string; volKind: EquityVolKind; payload: Record<string, unknown> };

/** Dividend curve of the underlying for the checks. */
export type DividendSelection =
  | { kind: 'spec'; spec: TermStructureSpec }
  | { kind: 'saved'; curveId: string }
  | { kind: 'none' };

/**
 * Request flag (inside `checks`) asking for every point of the local vol scan
 * (`arbitrage.local_vol_grid`). The engine's name (`VolSurfaceValidationChecks.
 * arbitrage_grid`); the platform proxy forwards it. Only valid with
 * `arbitrage`. One constant: if the backend names it differently, change it here.
 */
export const ARBITRAGE_GRID_FLAG = 'arbitrage_grid';

export interface ValidateOptions {
  surface: SurfaceUnderTest;
  dividend: DividendSelection;
  forwards?: ForwardExpiry[];
  /** `arbitrageGrid`: send ARBITRAGE_GRID_FLAG (the response can be several MB); omitted when off. */
  checks: { fit: boolean; arbitrage: boolean; simulation: boolean; arbitrageGrid?: boolean };
  simulation?: MonteCarloSpec;
  bands?: ValidationBands;
}

export const DEFAULT_BANDS: ValidationBands = {
  moneyness: [0.8, 0.9, 0.95, 1.05, 1.1, 1.2],
  maturities: [0.0833, 0.25, 0.5, 1, 2],
};

/** Strictly increasing, finite, > 0 (the engine's rule for band edges). */
export function bandEdgesValid(edges: number[]): boolean {
  if (edges.length === 0) return false;
  return edges.every((v, i) => Number.isFinite(v) && v > 0 && (i === 0 || v > edges[i - 1]));
}

/** Platform-only keys a stored payload carries (never part of an inline engine payload). */
function enginePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const { provenance: _provenance, ...rest } = payload;
  return rest;
}

export function buildValidateRequest(market: MarketSelection, opts: ValidateOptions): Record<string, unknown> {
  const body = buildMarketBody(market);
  if (opts.surface.kind === 'saved') {
    body.surface = { id: opts.surface.id };
  } else {
    body.surface = {
      kind: opts.surface.volKind,
      payload: enginePayload(opts.surface.payload),
      name: opts.surface.name,
    };
  }
  if (opts.dividend.kind === 'spec') body.dividend_curve_spec = opts.dividend.spec;
  if (opts.dividend.kind === 'saved') body.dividend_curve = { id: opts.dividend.curveId };
  if (opts.forwards && opts.forwards.length > 0) body.forwards = opts.forwards;
  if (!opts.checks.fit && !opts.checks.arbitrage && !opts.checks.simulation) {
    throw new Error('Select at least one check.');
  }
  const { arbitrageGrid, ...checks } = opts.checks;
  if (arbitrageGrid && !checks.arbitrage) throw new Error('The local vol grid needs the arbitrage check.');
  body.checks = arbitrageGrid ? { ...checks, [ARBITRAGE_GRID_FLAG]: true } : { ...checks };
  if (opts.checks.simulation) {
    if (!opts.simulation) throw new Error('The Monte Carlo check needs paths and a seed.');
    body.simulation = compact(opts.simulation as unknown as Record<string, unknown>);
  }
  if (opts.bands) {
    if (!bandEdgesValid(opts.bands.moneyness)) throw new Error('Moneyness band edges must be > 0 and strictly increasing.');
    if (!bandEdgesValid(opts.bands.maturities)) throw new Error('Maturity bucket edges must be > 0 and strictly increasing.');
    body.bands = { moneyness: opts.bands.moneyness, maturities: opts.bands.maturities };
  }
  return body;
}

export interface SheetQuery {
  underlying: string;
  quoteDate: string;
  snapshot: 'eod' | '1545';
  root: string;
  minDaysToExpiry?: number;
  spot?: number;
}

export function sheetQueryString(q: SheetQuery): string {
  const p = new URLSearchParams();
  p.set('underlying', q.underlying);
  p.set('quote_date', q.quoteDate);
  p.set('snapshot', q.snapshot);
  p.set('root', q.root);
  if (q.minDaysToExpiry !== undefined && Number.isFinite(q.minDaysToExpiry)) {
    p.set('min_days_to_expiry', String(q.minDaysToExpiry));
  }
  if (q.spot !== undefined && Number.isFinite(q.spot)) p.set('spot', String(q.spot));
  return p.toString();
}

export interface ParseInput {
  text: string;
  quoteDate?: string;
  spot?: number;
  snapshot?: 'eod' | '1545';
  root?: string;
  minDaysToExpiry?: number;
}

/** A pasted sheet: engine JSON when it parses as JSON, else CSV text. */
export function buildParseRequest(input: ParseInput): Record<string, unknown> {
  const text = input.text.trim();
  if (!text) throw new Error('Paste a CSV or an engine-JSON sheet first.');
  const body: Record<string, unknown> = {};
  let json: unknown;
  if (text.startsWith('{')) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('The pasted text starts like JSON but does not parse.');
    }
  }
  if (json && typeof json === 'object') body.sheet = json;
  else body.csv = text;
  if (input.quoteDate) body.quote_date = input.quoteDate;
  if (input.spot !== undefined && Number.isFinite(input.spot)) body.spot = input.spot;
  if (input.snapshot) body.snapshot = input.snapshot;
  if (input.root) body.root = input.root;
  if (input.minDaysToExpiry !== undefined && Number.isFinite(input.minDaysToExpiry)) {
    body.min_days_to_expiry = input.minDaysToExpiry;
  }
  return body;
}

// --- calls --------------------------------------------------------------------

/**
 * The licensed option-quote table. An install without one answers 200 with
 * `available: false` (older APIs: 503 `option_quotes_unavailable`).
 */
export function fetchUnderlyings(): Promise<OrchestratorResult<UnderlyingsResponse>> {
  return orchestratorGet<UnderlyingsResponse>('/v1/option-quotes/underlyings', { quiet: true });
}

export function fetchSheet(q: SheetQuery): Promise<OrchestratorResult<SheetResponse>> {
  return orchestratorGet<SheetResponse>(`/v1/option-quotes/sheet?${sheetQueryString(q)}`);
}

export function parseSheet(input: ParseInput): Promise<OrchestratorResult<SheetResponse>> {
  return orchestratorPost<SheetResponse>('/v1/option-quotes/sheet/parse', buildParseRequest(input));
}

export function calibrateForwards(
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<OrchestratorResult<ForwardsResponse>> {
  return orchestratorPost<ForwardsResponse>('/v1/calibrate-implied-forwards', body, { signal });
}

export function calibrateSurface(
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<OrchestratorResult<CalibrateResponse>> {
  return orchestratorPost<CalibrateResponse>('/v1/calibrate-vol-surface', body, { signal });
}

export function validateSurface(
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<OrchestratorResult<ValidateResponse>> {
  return orchestratorPost<ValidateResponse>('/v1/validate-vol-surface', body, { signal });
}

/** Save the implied dividend curve (the `dividend_curve` body, one call). */
export async function saveDividendCurve(body: CurveCreateBody): Promise<OrchestratorResult<{ id: string; name: string }>> {
  return curvesApi.create(body) as Promise<OrchestratorResult<{ id: string; name: string }>>;
}

/** Save one calibrated surface (a `save[]` entry as returned, one call). */
export async function saveSurface(body: SurfaceSaveBody): Promise<OrchestratorResult<{ id: string; name: string }>> {
  return volSurfacesApi.create(body as never) as Promise<OrchestratorResult<{ id: string; name: string }>>;
}

/** A vol-surface row stored in the engine's shape (re-exported for the panels). */
export { isEngineEquitySurfaceRow };

/** Every saved equity surface in the engine's shape (all pages). */
export async function listSavedEquitySurfaces(): Promise<SavedEquitySurface[]> {
  const out: SavedEquitySurface[] = [];
  let offset = 0;
  for (;;) {
    const res = await volSurfacesApi.list({ limit: 200, offset });
    if (!res.ok) throw new Error(res.envelope.error);
    const page = res.data as unknown as {
      items: Array<{ id: string; name: string; kind: string; payload?: Record<string, unknown>; created_at?: string }>;
      page: { has_more: boolean };
    };
    for (const row of page.items) {
      if (!isEngineEquitySurfaceRow(row)) continue;
      out.push({
        id: row.id,
        name: row.name,
        kind: row.kind as EquityVolKind,
        provenance: (row.payload?.provenance as Record<string, unknown> | undefined) ?? undefined,
        createdAt: row.created_at,
      });
    }
    if (!page.page.has_more) break;
    offset += 200;
  }
  return out;
}

/** Deep link that prices an equity option on a saved surface. */
export function equityOptionPriceLink(params: {
  volSurfaceId: string;
  asOf?: string;
  spot?: number;
  underlyingId?: string;
  discountCurveId?: string;
  dividendCurveId?: string;
}): string {
  const p = new URLSearchParams();
  p.set('vol_surface', params.volSurfaceId);
  if (params.asOf) p.set('as_of', params.asOf);
  if (params.spot !== undefined && Number.isFinite(params.spot)) p.set('spot', String(params.spot));
  if (params.underlyingId) p.set('underlying', params.underlyingId);
  if (params.discountCurveId) p.set('discount_curve', params.discountCurveId);
  if (params.dividendCurveId) p.set('dividend_curve', params.dividendCurveId);
  return `/products/equity-options/new?${p.toString()}`;
}
