import type { TimeUnit } from '../../../lib/types';

export type DisplayUnits = 'bps' | 'pct' | 'decimal';

// Optionlet surfaces and equity SurfaceFromPrices are not served by the vol
// tools (the orchestrator answers 422 vol_tool_surface_unsupported); equity
// surfaces from option quotes come with the equity vol workbench.
export type SurfaceType = 'Swaption' | 'EquityBlack';
export type OutputMode = 'Cube' | 'SmileSlice' | 'TermSlice' | 'ExpirySlice';
export type StrikeAxis = 'AbsoluteStrike' | 'SpreadFromATM';
export type SwaptionSurfaceKind = 'Constant' | 'AtmMatrix' | 'SmileCube' | 'SabrParams' | 'SabrCalibrate';
export type SabrParamName = 'alpha' | 'beta' | 'rho' | 'nu';
export type GridType = 'TenorGrid' | 'RangeGrid';
export type Tab = 'heatmap' | 'table' | 'diagnostics' | 'compare' | 'export';
export type SliceMode = 'Smile' | 'Term' | 'Expiry';
export type Period = { n: number; unit: TimeUnit };
export type SamplingPreset = 'Fast' | 'Standard' | 'HQ';
