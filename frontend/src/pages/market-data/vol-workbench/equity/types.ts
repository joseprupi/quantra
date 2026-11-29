/**
 * Shapes of the equity-vol chain (option quotes → implied forwards → surface
 * → validation). The orchestrator returns the engine's response VERBATIM
 * under `result` (OpenAPI types it as a free dict), so the engine fields read
 * by the panels are typed here, from the engine's response tables
 * (engine 0.16.7: CalibrateImpliedForwardsResponse,
 * CalibrateVolSurfaceResponse, ValidateVolSurfaceResponse). Every engine
 * field is optional: the engine keeps presence (an absent value means "not
 * computed", never 0).
 */
import type { components } from '../../../../lib/api/_generated/orchestrator';

export type Schemas = components['schemas'];

// --- option quotes -----------------------------------------------------------

export interface OptionQuoteLine {
  expiry: string;
  strike: number;
  call_bid?: number;
  call_ask?: number;
  put_bid?: number;
  put_ask?: number;
  call_volume?: number;
  put_volume?: number;
  call_open_interest?: number;
  put_open_interest?: number;
}

export interface OptionQuoteSheet {
  id?: string;
  underlying_id: string;
  option_style?: string;
  quotes: OptionQuoteLine[];
}

export interface SpotQuote {
  id: string;
  kind?: string;
  value: number;
  quote_type?: string;
}

/** `source` of a sheet response: what was read and how (plus the licence). */
export interface SheetSource {
  file?: string;
  snapshot?: string;
  lines?: number;
  expiries?: string[];
  root_used?: string | null;
  roots_present?: string[];
  spot_from?: string;
  min_days_to_expiry?: number | null;
  expiries_dropped_min_days?: string[];
  source?: string;
  license?: string;
  licensed?: boolean;
  [key: string]: unknown;
}

/** `GET /v1/option-quotes/sheet` and `POST /v1/option-quotes/sheet/parse`. */
export interface SheetResponse {
  as_of_date: string;
  spot: SpotQuote;
  sheet: OptionQuoteSheet;
  source: SheetSource;
  licensed: boolean;
}

/** What a loaded sheet is, for the labels on every table and chart. */
export type SheetKind = 'licensed' | 'synthetic' | 'published' | 'pasted' | 'uploaded' | 'edited';

export interface UnderlyingRoot {
  root: string;
  rows: number;
  expiries: number;
  first_expiry: string;
  last_expiry: string;
  source?: string;
  license?: string;
}

export interface UnderlyingQuoteDate {
  quote_date: string;
  roots: UnderlyingRoot[];
}

export interface UnderlyingItem {
  underlying: string;
  underlying_id: string;
  quote_dates: UnderlyingQuoteDate[];
}

export interface UnderlyingsResponse {
  /** False when this install has no option-quote table (the default). */
  available?: boolean;
  licensed: boolean;
  items: UnderlyingItem[];
  /** Why the table is not available. */
  reason?: string;
}

// --- engine blocks -----------------------------------------------------------

export interface QuoteFilter {
  max_relative_spread?: number;
  min_quotes_per_expiry?: number;
  moneyness_window?: number;
  min_open_interest?: number;
}

export interface DroppedLine {
  expiry?: string;
  strike?: number;
  reason: string;
}

export interface ForwardExpiry {
  expiry: string;
  time?: number;
  usable?: boolean;
  dropped_reason?: string;
  quotes_used?: number;
  quotes_dropped?: number;
  dropped?: DroppedLine[];
  forward?: number;
  implied_discount_factor?: number;
  curve_discount_factor?: number;
  implied_funding_bp?: number;
  implied_dividend_yield?: number;
  fit_residual_rmse?: number;
  max_abs_residual?: number;
}

export interface TermStructureSpec {
  id: string;
  day_counter?: string;
  interpolator?: string;
  bootstrap_trait?: string;
  reference_date?: string;
  points?: unknown[];
  [key: string]: unknown;
}

export interface ForwardsResult {
  sheet_id?: string;
  underlying_id?: string;
  spot?: number;
  filter?: QuoteFilter;
  expiries: ForwardExpiry[];
  forwards?: Array<{ expiry: string; time?: number; forward?: number; implied_dividend_yield?: number }>;
  dividend_curve_spec?: TermStructureSpec;
}

/** What the platform resolved (echoed by all three routes). */
export interface MarketInputsEcho {
  as_of_date: string;
  underlying_id: string;
  spot: number;
  spot_from?: string | null;
  discounting_curve: string;
  dividend_curve: string;
  sheet: {
    id?: string;
    lines?: number;
    expiries?: string[] | null;
    snapshot?: string | null;
    root_used?: string | null;
    underlying?: string | null;
    quote_date?: string;
    licensed?: boolean;
    source?: string | null;
    license?: string | null;
  };
  surface?: { id: string | null; name: string; kind: string; provenance?: Record<string, unknown> | null };
}

/** A `POST /v1/curves` body (the implied dividend curve, value curve). */
export type CurveCreateBody = Schemas['CurveCreate'];

export interface ForwardsResponse {
  request_id: string;
  inputs: MarketInputsEcho;
  result: ForwardsResult;
  dividend_curve: CurveCreateBody | null;
}

export type FitMethod = 'AndreasenHuge' | 'SviPerExpiry' | 'Ssvi';
export type EquityVolKind = 'BlackVolSpec' | 'SviVolSpec' | 'SsviVolSpec';

export interface PeriodSpec {
  n: number;
  unit: string;
}

export interface BlackGridPayload {
  base?: Record<string, unknown>;
  expiries?: PeriodSpec[];
  strikes?: number[];
  surface_vols?: { n_rows: number; n_cols: number; values: number[] };
  [key: string]: unknown;
}

export interface VolSurfaceSpecOut {
  id: string;
  payload_type: EquityVolKind | string;
  payload: Record<string, unknown>;
}

export interface SurfaceExpiry extends ForwardExpiry {
  svi?: { a: number; b: number; sigma: number; rho: number; m: number };
  ssvi?: Record<string, number>;
  butterfly_action?: string;
  calendar_refit?: boolean;
  calendar_fit_action?: string;
  calendar_violations?: number;
  calendar_action?: string;
  grid_points_filled?: number;
}

export interface CalibrateResult {
  sheet_id?: string;
  underlying_id?: string;
  spot?: number;
  method?: FitMethod;
  forwards_source?: string;
  filter?: QuoteFilter;
  expiries: SurfaceExpiry[];
  strikes_as_moneyness?: number[];
  grid_strikes?: number[];
  grid_expiries?: string[];
  vol_surface_spec?: VolSurfaceSpecOut;
  vol_surface_spec_svi?: VolSurfaceSpecOut;
  vol_surface_spec_ssvi?: VolSurfaceSpecOut;
  vol_surface_spec_svi_note?: string;
  arbitrage_free?: boolean;
  arbitrage_free_svi?: boolean;
  arbitrage_free_ssvi?: boolean;
  svi_local_vol_refit_action?: string;
}

/** One `POST /v1/vol-surfaces` body returned by the calibration. */
export interface SurfaceSaveBody {
  name: string;
  kind: EquityVolKind;
  payload: Record<string, unknown> & { provenance?: Record<string, unknown> };
}

export interface CalibrateResponse {
  request_id: string;
  inputs: MarketInputsEcho;
  result: CalibrateResult;
  save: SurfaceSaveBody[];
}

// --- validation ----------------------------------------------------------------

export interface BandCell {
  moneyness_min?: number;
  moneyness_max?: number;
  time_min?: number;
  time_max?: number;
  count: number;
  inside?: number;
  within_noise?: number;
  rms_vol_error?: number;
  max_abs_vol_error?: number;
}

export interface FitQuote {
  expiry: string;
  time?: number;
  strike: number;
  moneyness?: number;
  option_type?: string;
  bid?: number;
  ask?: number;
  mid?: number;
  market_vol?: number;
  model_vol?: number;
  model_price?: number;
  inside_spread?: boolean;
  vol_error?: number;
  price_error?: number;
  /** Black-76 implied vols of the bid and of the ask (engine bd8a9c0; absent when the price has no implied vol, e.g. a zero bid; never 0). */
  bid_vol?: number;
  ask_vol?: number;
}

export interface AtmError {
  expiry: string;
  time?: number;
  strike?: number;
  moneyness?: number;
  market_vol?: number;
  model_vol?: number;
  vol_error?: number;
}

export interface FitValidation {
  count?: number;
  inside?: number;
  rms_vol_error?: number;
  max_abs_vol_error?: number;
  max_abs_price_error?: number;
  quotes?: FitQuote[];
  bands?: BandCell[];
  atm_error_per_expiry?: AtmError[];
  verdict?: string;
}

export interface LocalVolCheck {
  arbitrage_free?: boolean;
  times?: number;
  strikes?: number;
  points?: number;
  refused?: number;
  first_refusal?: string;
  min_local_variance?: number;
  min_local_variance_time?: number;
  min_local_variance_strike?: number;
}

export interface SviSliceCheck {
  expiry: string;
  time?: number;
  butterfly_min_g?: number;
  butterfly_min_g_k?: number;
  wing_slope?: number;
  calendar_min_dw?: number;
  calendar_min_dw_k?: number;
  calendar_min_forward_vol?: number;
}

export interface SsviSliceCheck {
  expiry: string;
  time?: number;
  theta?: number;
  rho?: number;
  psi?: number;
  margin_butterfly_psi?: number;
  margin_butterfly_psi2?: number;
  margin_calendar_theta?: number;
  margin_calendar_psi?: number;
  margin_calendar_a?: number;
}

/** One scan time of `local_vol_grid` (strikes differ from row to row; local vol 0 at a refused point). */
export interface LocalVolGridRow {
  time: number;
  strikes: number[];
  local_vols: number[];
  /** Indices into `strikes` of the refused points. */
  refused: number[];
}

/** A strike clamp the note's local vol applies (`PerExpiry` up to `time`, or `Surface`). An edge is absent on an open side. */
export interface ClampEdge {
  scope: string;
  expiry?: string;
  time?: number;
  strike_min?: number;
  strike_max?: number;
}

export interface ArbitrageValidation {
  arbitrage_free?: boolean;
  /** Present when the request asked for the scanned grid (`checks.arbitrage_grid`). */
  local_vol_grid?: { rows: LocalVolGridRow[] };
  clamp_edges?: ClampEdge[];
  local_vol_check?: LocalVolCheck;
  svi_slices?: SviSliceCheck[];
  ssvi_check?: { violations?: string[]; [key: string]: unknown };
  ssvi_slices?: SsviSliceCheck[];
  violations?: string[];
  verdict?: string;
}

export interface SimulationQuote extends FitQuote {
  mc_price?: number;
  standard_error?: number;
  mc_vol?: number;
  within_noise?: boolean;
}

export interface SimulationValidation {
  paths?: number;
  time_steps?: number;
  seed?: number;
  count?: number;
  inside?: number;
  within_noise?: number;
  max_abs_price_error?: number;
  max_abs_vol_error?: number;
  max_standard_error?: number;
  quotes?: SimulationQuote[];
  bands?: BandCell[];
  verdict?: string;
}

export interface ValidationExpiry extends ForwardExpiry {
  discount_factor?: number;
}

export interface ValidateResult {
  inputs_echo?: {
    volatility_id?: string;
    shape?: string;
    underlying_id?: string;
    spot?: number;
    forwards_source?: string;
    moneyness_edges?: number[];
    maturity_edges?: number[];
    [key: string]: unknown;
  };
  expiries?: ValidationExpiry[];
  fit?: FitValidation;
  arbitrage?: ArbitrageValidation;
  simulation?: SimulationValidation;
  timing?: Record<string, number>;
}

export interface ValidateResponse {
  request_id: string;
  inputs: MarketInputsEcho;
  result: ValidateResult;
}

export interface MonteCarloSpec {
  paths: number;
  seed: number;
  sequence?: 'Sobol' | 'PseudoRandom';
  steps_per_year?: number;
  antithetic?: boolean;
  brownian_bridge?: boolean;
}

export interface ValidationBands {
  moneyness: number[];
  maturities: number[];
}

/** A saved equity vol surface (an `app.vol_surfaces` row in the engine's shape). */
export interface SavedEquitySurface {
  id: string;
  name: string;
  kind: EquityVolKind;
  provenance?: Record<string, unknown>;
  createdAt?: string;
}
